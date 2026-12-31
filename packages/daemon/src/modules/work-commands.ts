import { grantCeiling } from "./work-grant.js";
import type { WorkServices } from "./work-runtime.js";
import { bindReviews, requireBoundary } from "./work-boundary.js";
import { blindDraftPort } from "./work-blind.js";
import { collectEffectiveAttestations, recordReview } from "./work-review.js";
import { fingerprint } from "./catalog.js";
import { shared } from "./work-releases.js";
import { digest } from "./publications.js";
import { waitingForUser } from "./work-clarification.js";
import { submissionResult } from "./work-guidance.js";
import { prepareSteps, requireResultConsent, resolveCompletionPolicy, type Definition } from "./work-revision.js";
import { requireOutputs } from "./work-outputs.js";
import { requiredSyntax } from "./verifier.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isStepOutput, put } from "@keelbay/core";
import { z } from "zod";
import { grantEpochs, type GrantEpochs, type TurnOrigin, requireThat } from "./host.js";
import { planAutoDispatchOrigin } from "./plan.js";
import { active, projectPin, type Request, type AcceptanceDecision, stepOf, submit, type Work } from "./model.js";
import { now } from "./work-runtime.js";
import type { WorkAccess } from "./work-access.js";
import type { WorkViews } from "./work-views.js";
import type { WorkLifecycle } from "./work-lifecycle.js";

type Mutable = { work: Work; defined?: true; acceptance?: AcceptanceDecision; attemptId?: string; reason?: string };

export class WorkCommands {
  constructor(
    private readonly services: Pick<
      WorkServices,
      "host" | "inputs" | "releases" | "publications" | "records" | "requests" | "dispatch" | "acceptance"
    >,
    private readonly access: WorkAccess,
    private readonly views: WorkViews,
    private readonly lifecycle: WorkLifecycle,
  ) {}

  private receipt(
    w: Work,
    revision: number,
    attemptId: string | undefined,
    replayed: boolean,
    acceptanceId?: string,
  ) {
    const a = attemptId && w.attempts.find((t) => t.id === attemptId);
    return {
      workId: w.workId,
      revision,
      replayed,
      ...(acceptanceId ? { acceptanceId } : {}),
      ...(a ? { attemptId, stepId: a.stepId, stepRevision: a.stepRevision, delivery: this.access.delivery(a) } : {}),
      ...(a && a.pendingResult ? { awaitingDeliveryEvidence: true } : {}),
    };
  }

  private async commit(
    actor: string,
    action: string,
    input: Request & { waitForNativeStart?: false },
    apply: (w?: Work) => Mutable,
  ) {
    const key = digest([actor, input.idempotencyKey]);
    // Response timing is not a second dispatch or a different decision.
    const { waitForNativeStart, ...command } = input;
    const fingerprint = digest([action, command]);
    const existing = this.services.requests.get(key);
    if (existing) {
      const w = this.access.find(existing, actor);
      const receipt = w.requests.find((r) => r.key === key)!;
      requireThat(receipt.digest === fingerprint, "idempotency_conflict");
      return this.receipt(w, receipt.revision, receipt.attemptId, true, receipt.acceptanceId);
    }
    const {
      work: w,
      attemptId,
      acceptanceId,
      pending,
    } = this.services.host.store.command(this.services.host.bus, (tx) => {
      const previous = input.workId ? this.access.find(input.workId, actor) : undefined;
      if (previous) {
        if (action !== "submit") requireThat(this.access.owns(actor, previous), "purpose_denied", 403);
        requireThat(action === "submit" || previous.revision === input.expectedRevision, "stale_revision");
        requireThat(previous.control !== "cancelled", "cancelled");
        if (waitingForUser(previous, this.services.host))
          requireThat(["control", "answer", "revise", "plan_set"].includes(action), "awaiting_user_answer");
        if (!["control", "submit", "revise", "plan_set"].includes(action)) {
          requireThat(previous.control === "active" && !this.services.acceptance.sealed(previous), "not_active");
          requireThat(!previous.rule || this.access.rules(previous), "module_unavailable");
        }
      }
      const result = apply(previous && structuredClone(previous));
      const w = result.work;
      // Bind once for every new graph, including graph-producing plugins.
      // A replay of the same command returned above without consuming a seal.
      if (!previous || result.defined) bindReviews(this.services.host, tx, w, previous);
      const acceptanceId = this.services.acceptance.commit(tx, w, previous?.revision, result.acceptance);
      this.lifecycle.advance(w, tx);
      const attemptId = result.attemptId;
      w.log.push({ actor, action, at: now(), revision: w.revision, reason: result.reason });
      w.requests.push({
        key,
        digest: fingerprint,
        revision: w.revision,
        attemptId,
        ...(acceptanceId ? { acceptanceId } : {}),
      });
      this.lifecycle.save(tx, w);
      put(tx, this.services.requests, key, w.workId);
      return { work: w, attemptId, acceptanceId, pending: this.services.dispatch.stage(tx, w) };
    });
    // T1 has committed. Failure of the fast path must not report a rejected command.
    const wait = action === "submit" || (actor === "user" && waitForNativeStart === false) ? "local" : "all";
    const dispatch = await this.services.host.bus.flushPending(pending, wait).catch(() => "pending" as const);
    const receipt = this.receipt(w, w.revision, attemptId, false, acceptanceId);
    if (dispatch === "pending") return { ...receipt, dispatchPending: true };
    if (action === "ask")
      return { ...receipt, guidance: "Waiting for the user. End this turn. Do not poll or send another message." };
    if (actor !== "user" && actor === w.owner && ["plan_set", "dispatch", "review", "revise", "start", "team_start"].includes(action)) {
      try {
        const latest = this.services.records.get(w.workId);
        if (latest && latest.revision === w.revision && this.access.owns(actor, latest))
          return { ...receipt, ...this.views.coordinatorGuidance(actor, latest) };
      } catch {
        // A failed optional projection cannot undo a committed command.
        return { ...receipt, guidance: "Command accepted. Read keelbay_work_get for current state. Do not resend." };
      }
    }
    return receipt;
  }

  define<T extends Request & { roomId: string; project?: z.output<typeof projectPin> }>(
    actor: string,
    action: string,
    input: T,
    definition: Definition | ((previous?: Work) => Definition),
    origin?: TurnOrigin,
  ) {
    return this.commit(actor, action, input, (previous) => {
      const roomId = input.roomId;
      requireThat(this.services.host.bus.conversations.get(roomId)?.kind === "room", "unavailable", 404);
      requireThat(!previous || previous.roomId === roomId, "room_mismatch");
      requireThat(!previous || previous.control === "active", "not_active");
      requireThat(!previous?.rule || this.access.rules(previous), "module_unavailable");
      const owner = previous?.owner ?? actor;
      const grant = this.services.host.grant(roomId, owner);
      requireThat(owner === "user" || grant?.delegate, "delegation_not_granted", 403);
      // Materialize partial edits only after replay, ownership and revision
      // checks. The idempotency digest covers the caller's original request.
      const proposed = typeof definition === "function" ? definition(previous) : definition;
      const { title: proposedTitle, objective, rule, restart } = proposed;
      const normalizedTitle =
        proposedTitle !== undefined ? proposedTitle.replace(/\s+/gu, " ").trim() || undefined : previous?.title;
      const nextPolicy = resolveCompletionPolicy({
        actor,
        roomId,
        specs: proposed.specs,
        requested: proposed.completionPolicy,
        previous,
        roomAutoDefault: this.services.host.roomAutoDefault(roomId, actor),
      });
      const liveEpochs = grant ? grantEpochs(grant) : undefined;
      const nextGrantEpochs: GrantEpochs | undefined =
        owner === "user"
          ? undefined
          : !previous
            ? { ...liveEpochs }
            : (() => {
                const prevCeil = grantCeiling(previous);
                const same = (a?: string, b?: string) => (a && b && a === b ? a : undefined);
                const delegate = same(prevCeil.delegate, liveEpochs?.delegate);
                const accept = same(prevCeil.accept, liveEpochs?.accept);
                const support = same(prevCeil.support, liveEpochs?.support);
                const auto =
                  delegate && actor === "user" && proposed.explicitAutoDispatch && grant?.auto
                    ? liveEpochs?.auto
                    : same(prevCeil.auto, liveEpochs?.auto);
                return {
                  ...(delegate ? { delegate } : {}),
                  ...(auto ? { auto } : {}),
                  ...(accept ? { accept } : {}),
                  ...(support ? { support } : {}),
                };
              })();
      const w: Work = previous ?? {
        workId: randomUUID(),
        revision: 0,
        roomId,
        owner,
        ...(owner !== "user" && grant
          ? {
              ownerBinding: { sessionId: grant.sessionId, epoch: grant.epoch, membershipEpoch: grant.membershipEpoch },
              grantEpochs: nextGrantEpochs,
            }
          : {}),
        generation: liveEpochs?.delegate ?? grant?.generation,
        objective,
        steps: [],
        attempts: [],
        control: "active",
        history: [],
        requests: [],
        log: [],
      };
      if (!previous && origin?.messageId && !origin.assignment && actor !== "user") {
        const post = this.services.host.turnSource(actor, origin);
        if (
          post.conversationId === roomId &&
          post.senderId === "user" &&
          post.source === "user" &&
          post.target.kind === "room" &&
          !post.mentions.length &&
          !post.dispatch &&
          !post.derivedFrom?.length &&
          !post.acceptanceRef
        ) {
          w.roomRequest = { messageId: post.id, revision: post.revision };
        }
      }
      if (previous && previous.objective !== objective) delete w.roomRequest;
      const project = input.project === undefined ? w.project : (input.project ?? undefined);
      const scopeChanged = !isDeepStrictEqual(project, w.project);
      // Owner-adopted project-bound Team Policies (`team_start`) inherit their exact owner-pinned project on initial creation;
      // Coordinators can never choose or mutate project bindings on ordinary works or revisions.
      requireThat(!scopeChanged || actor === "user" || (!previous && action === "team_start"), "project_owner_required", 403);
      if (scopeChanged) proposed.dirty = new Set(proposed.specs.map((s) => s.id));
      const previousRule = this.access.rules(w);
      const authorSources = this.services.host.prior(actor);
      const { next, dirty, pendingContracts } = prepareSteps(
        this.services.host,
        actor,
        w,
        previousRule,
        { ...proposed, completionPolicy: nextPolicy },
        {
          deliveryState: (a) => this.access.delivery(a)?.state,
          needsRelease: (work, step) => this.access.needsRelease(work, step),
          check: (step) => {
            this.services.inputs.validate(w, step);
            this.access.includeInstructions(w, step, authorSources);
            this.access.requireAssignable(w, step);
          },
        },
      );
      if (previous) {
        requireThat(
          action !== "plan_set" ||
            dirty.size ||
            normalizedTitle !== previous.title ||
            !isDeepStrictEqual(rule, previous.rule) ||
            nextPolicy !== previous.completionPolicy,
          "plan_unchanged",
          409,
        );
        w.history.push({
          project: previous.project,
          ...(previous.title ? { title: previous.title } : {}),
          objective: previous.objective,
          revision: previous.revision,
          steps: previous.steps,
          rule: previous.rule,
          ...(previous.completionPolicy !== undefined ? { completionPolicy: previous.completionPolicy } : {}),
          ...(previous.grantEpochs !== undefined ? { grantEpochs: previous.grantEpochs } : {}),
        });
      }
      if (scopeChanged) {
        pendingContracts.clear();
        w.project = project;
        delete w.roomRequest;
      }
      w.steps = next;
      if (normalizedTitle) w.title = normalizedTitle;
      else delete w.title;
      w.objective = objective;
      w.revision++;
      w.rule = rule;
      if (nextPolicy !== undefined) w.completionPolicy = nextPolicy;
      else delete w.completionPolicy;
      if (nextGrantEpochs !== undefined) w.grantEpochs = nextGrantEpochs;
      // Check actual downstream recipients, including retained steps and new
      // consumers added by an edit, before any attempt can be dispatched.
      for (const step of next)
        for (const link of shared(step)) {
          const bound = this.services.releases.input(w, step, link);
          if (!bound) continue;
          for (const actor of this.access.recipients(w, step.id))
            requireThat(
              this.services.host.allowedParents(actor, bound.item.resources, w.roomId),
              "release_audience_denied",
              403,
            );
        }
      if (
        this.access.rules(w)?.automatic(w) &&
        (!previous || proposed.explicitAutoDispatch || planAutoDispatchOrigin(w).source === "explicit")
      ) {
        requireThat(this.access.hasCapability(w, "auto"), "automatic_dispatch_denied", 403);
      }
      const impacted = this.access.rules(w)?.dependents(w, dirty) ?? dirty;
      for (const s of w.steps) {
        if (impacted.has(s.id)) {
          if (pendingContracts.has(s.id)) s.retained = pendingContracts.get(s.id);
          else if (!dirty.has(s.id)) this.lifecycle.suspend(w, s);
          s.current = undefined;
          s.revision++;
        }
      }
      requireBoundary(this.services.host, w, this.access.rules(w));
      for (const step of w.steps) {
        if (!step.requiredResources?.length) continue;
        const scope = this.access.scope(w, step, active(w, step));
        this.services.host.validateRequiredSupply(this.access.required(scope));
      }
      if (restart) {
        // A change of worker must not silently restart a different producer.
        requireThat(dirty.size === 1 && dirty.has(restart.stepId), "reassignment_changed");
        for (const id of restart.renew) {
          const downstream = stepOf(w, id);
          requireResultConsent(this.services.host, actor, w.owner, downstream.assignee.sessionId);
          downstream.approveResult = true;
        }
        const step = stepOf(w, restart.stepId);
        const attemptId = this.lifecycle.begin(w, step, false);
        active(w, step)!.redo = { retryOf: restart.retryOf, reason: restart.reason };
        return { work: w, defined: true, attemptId, reason: restart.reason };
      }
      const attemptId =
        action === "start" && !this.access.needsRelease(w, next[0]!) ? this.lifecycle.begin(w, next[0]!, false) : undefined;
      return { work: w, defined: true, attemptId };
    });
  }

  mutate(actor: string, action: string, input: Request, apply: (w: Work) => Partial<Mutable> | void) {
    return this.commit(actor, action, input, (previous) => {
      requireThat(previous, "work_required", 422);
      return { work: previous, ...apply(previous) };
    });
  }

  async submitResult(actor: string, input: z.output<typeof submit>, recheck?: () => void) {
    const { bus } = this.services.host;
    const before = this.access.find(input.workId, actor);
    const attempt = before.attempts.find((a) => a.id === input.attemptId);
    requireThat(
      attempt && attempt.assignee.sessionId === actor && this.services.host.current(before.roomId, attempt.assignee),
      "wrong_assignee",
      403,
    );
    const beforeStep = before.steps.find((s) => s.current === attempt.id);
    const replay = this.services.requests.has(digest([actor, input.idempotencyKey]));
    requireThat(replay || beforeStep, "stale_attempt");
    const prior = this.access.delivery(attempt);
    let verified: ReadonlyMap<string, string> | undefined;
    if (!replay) {
      requireThat(before.control !== "cancelled", "cancelled");
      requireThat(
        beforeStep && !attempt.items && !attempt.pendingResult && !this.services.acceptance.sealed(before),
        "stale_attempt",
      );
      requireThat(this.access.authorizedForAttempt(before, beforeStep, attempt), "purpose_denied", 403);
      requireThat(prior && ["submitted", "dispatching", "uncertain"].includes(prior.state), "not_dispatched");
      if (input.changeRequests?.some((i) => i.quote !== undefined))
        this.services.publications.requireRead(actor, attempt.id, attempt.inputs);
      verified = this.services.publications.verifyInputs(attempt.inputs, input.changeRequests);
    }
    const items = replay
      ? []
      : await this.services.publications.prepare(
          before,
          beforeStep!,
          attempt,
          input.items,
          requiredSyntax(before, beforeStep!, this.access.rules(before)),
        );
    // The host observation is obtained outside SQLite. Never accept a proof from the tool caller.
    const evidence = prior?.state === "uncertain" && prior.submissionId ? await bus.evidenceFor(prior) : undefined;
    recheck?.();
    const receipt = await this.mutate(actor, "submit", input, (w) => {
      const step = stepOf(w, attempt.stepId);
      const a = active(w, step);
      requireThat(
        a && a.id === input.attemptId && !a.items && !a.pendingResult && !this.services.acceptance.sealed(w),
        "stale_attempt",
      );
      requireThat(
        this.services.host.current(w.roomId, a.assignee) &&
          a.assignee.sessionId === actor &&
          this.services.host.bus.sessions.get(actor)?.communicationEnabled,
        "wrong_assignee",
        403,
      );
      const d = this.access.delivery(a);
      requireThat(
        d &&
          d.recipientSessionId === actor &&
          (d.bindingEpoch ?? 1) === a.assignee.epoch &&
          ["submitted", "dispatching", "uncertain"].includes(d.state),
        "not_dispatched",
      );
      requireThat(!w.rule || this.access.rules(w), "module_unavailable");
      requireThat(this.access.authorizedForAttempt(w, step, a), "purpose_denied", 403);
      requireThat(this.access.isValid(w, step, a), "stale_input");
      requireOutputs(step.produces, items);
      requireThat(
        isDeepStrictEqual([...(input.consumed ?? [])].sort(), a.inputs.map((i) => i.ref).sort()),
        "missing_input",
        422,
      );
      requireThat(
        this.services.host.bus.sessions.get(actor)?.communicationEnabled && w.revision === before.revision,
        "stale_revision",
      );
      requireThat(
        items.every((i) => this.services.publications.available(i)),
        "publication_unavailable",
        410,
      );
      // Single-pass transactional read coverage & review verification (contract-check):
      // collect effective attestations once and check each input's exact `(actor, bindingEpoch, attemptId)`
      // full read coverage exactly once (attested inputs first so missing attested reads deterministically
      // return `422 incomplete_original`, while ordinary unread inputs retain `422 original_not_read`).
      const effectiveAtts = collectEffectiveAttestations(input);
      const attestedRefSet = new Set(effectiveAtts.map((att) => att.ref));
      const orderedInputs = [
        ...a.inputs.filter((i) => attestedRefSet.has(i.ref)),
        ...a.inputs.filter((i) => !attestedRefSet.has(i.ref)),
      ];
      for (const inp of orderedInputs) {
        const complete = this.services.publications.coverage(actor, a.assignee.epoch, a.id, inp) === "complete";
        requireThat(
          complete,
          attestedRefSet.has(inp.ref) ? "incomplete_original" : "original_not_read: " + inp.ref,
          422,
        );
      }
      const rules = this.access.rules(w);
      recordReview(
        w,
        step,
        a,
        rules,
        input,
        verified,
        {
          verifyIndependentIdentity: (producerAttempt) => {
            requireThat(producerAttempt, "independent_reviewer_required", 422);
            const revSession = this.services.host.bus.sessions.get(a.assignee.sessionId);
            const prodSession = this.services.host.bus.sessions.get(producerAttempt.assignee.sessionId);
            requireThat(revSession?.nativeIdentity && prodSession?.nativeIdentity, "review_identity_unavailable", 422);
            const revNative = fingerprint([revSession.provider, revSession.nativeIdentity]);
            const prodNative = fingerprint([prodSession.provider, prodSession.nativeIdentity]);
            const revPin = a.agentPin ?? this.services.host.agentPin(revSession.id);
            const prodPin = producerAttempt.agentPin ?? this.services.host.agentPin(prodSession.id);
            const revAgent = revPin ? this.services.host.agentAttribution(revPin)?.agentId : undefined;
            const prodAgent = prodPin ? this.services.host.agentAttribution(prodPin)?.agentId : undefined;
            // Fail closed when a pinned session is missing agentAttribution (aligned with work-boundary.ts:20, ui-check).
            requireThat((!revPin || !!revAgent) && (!prodPin || !!prodAgent), "review_identity_unavailable", 422);
            requireThat(
              revSession.id !== prodSession.id &&
                revNative !== prodNative &&
                !(revAgent && prodAgent && revAgent === prodAgent),
              "independent_reviewer_required",
              422,
            );
          },
        },
        effectiveAtts,
      );
      rules?.validateResult?.(w, a, items);
      // The room can only receive a result within the sender's existing
      // disclosure boundary. An independent lookup limits onward access,
      // but it can never be claimed as a supply for this attempt.
      const resources = this.access.resultResources(w, step, a.inputs, a);
      if (this.access.hasPresetRetiredDelegate(w)) {
        requireThat(this.services.host.allowedParents(actor, resources, w.roomId), "resource_withdrawn", 403);
        for (const reader of this.access.recipients(w, step.id)) {
          if (reader === w.owner) continue;
          requireThat(this.services.host.allowedParents(reader, resources, w.roomId), "resource_withdrawn", 403);
        }
      } else {
        requireThat(this.access.canExchange(w.roomId, w.owner, actor, [], resources), "resource_withdrawn", 403);
      }
      const required = step.requiredResources ?? [];
      const declared = [...new Set([...required, ...(input.usedResources ?? [])])];
      this.services.host.requireSupply(actor, a.assignee.epoch, a.id, declared, () =>
        JSON.stringify([input.items, input.changeRequests, input.attestations, input.reviewGap, input.candidateReviews]),
      );
      if (required.length) {
        const coverage = this.services.host.originalCoverage(actor, a.assignee.epoch, a.id, required);
        requireThat(
          required.every((id) => coverage.some((c) => c.version === id && c.coverage === "complete")),
          "required_original_incomplete",
          422,
        );
      }
      if (resources.length)
        for (const i of items) {
          i.resources = resources;
          i.effectiveContextHash = digest([i.effectiveContextHash, resources]);
        }
      const sealed =
        step.reviewMode === "blind" ? blindDraftPort(this.services.host)?.open(w, step) : undefined;
      requireThat(input.blindDigest === sealed?.digest && (step.reviewMode !== "blind" || !!sealed), "blind_draft_required");
      a.consumption = {
        actor,
        at: now(),
        refs: input.consumed ?? [],
        resources: input.usedResources,
        ...(sealed && { blindDigest: sealed.digest }),
      };
      if (evidence) bus.confirmEvidence(d, evidence);
      a.pendingResult = {
        items,
        at: now(),
        deliveryId: d.id,
        submissionId: d.submissionId,
      };
      return { attemptId: a.id };
    });
    const requests = input.reviewGap
      ? "incomplete"
      : attempt.inputs.some(isStepOutput) && this.access.rules(before)?.changeRequests
        ? (input.changeRequests?.length ?? 0)
        : undefined;
    return { result: submissionResult(receipt, requests), ...receipt };
  }
}
