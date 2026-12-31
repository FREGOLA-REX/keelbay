import { stepSpec } from "./work-revision.js";
import type { WorkServices } from "./work-runtime.js";
import { blindDraftPort } from "./work-blind.js";
import { reviewBlock } from "./work-boundary.js";
import { feedbackView } from "./work-feedback.js";
import { reviewFields } from "./work-review.js";
import { hasDelimitedInput } from "./work-open.js";
import type { IndividualChecks } from "./learning/individual.js";
import type { RoomDeliveries, WorkProgress, WorkSummary } from "@keelbay/core";
import { shared, ROOM_PAGE_SIZE } from "./work-releases.js";
import { excerpt } from "./source-text.js";
import type { Context } from "./context.js";
import { digest } from "./publications.js";
import { currentQuestion, waitingForUser } from "./work-clarification.js";
import {
  canCorrectStep,
  deliveryNotificationKey,
  deriveCoordinatorAvailability,
  deriveCurrentRevisionDelivery,
  deriveNotificationStatus,
  deriveStepBlocker,
  type WorkNotificationRecord,
} from "./work-delivery.js";
import { acceptanceSelection, missingResult, submissionGuidance } from "./work-guidance.js";
import { recoveryOptions } from "./work-recovery.js";
import { isTraceLimit, workDisplayTitle } from "@keelbay/core";
import { type TurnOrigin, type Supply, SUPPLY_LIMIT, requireThat } from "./host.js";
import { active, type Attempt, effectiveCompletionPolicy, type Step, type Work } from "./model.js";
import { MAX_ATTEMPTS } from "./work-runtime.js";
import type { WorkAccess } from "./work-access.js";

export class WorkViews {
  constructor(
    private readonly services: Pick<
      WorkServices,
      "host" | "releases" | "publications" | "records" | "questions" | "deliveries" | "acceptance" | "notifications"
    >,
    private readonly access: WorkAccess,
  ) {}

  submission(w: Work, s: Step, a: Attempt, origin?: TurnOrigin, resources?: Supply[]) {
    const inline = resources !== undefined;
    if (a.items || a.pendingResult) return;
    // work_get includes text in this same response. Its ledger is committed
    // after assembly, so only separately paged files can still be missing.
    const missing = a.inputs.filter(
      (i) => (!inline || i.file) && !this.services.publications.wasRead(a.assignee.sessionId, a.id, i),
    );
    const uploads =
      this.services.host.has("communication") && (!origin?.allowed || origin.allowed.includes("keelbay_artifact_put"));
    const review = this.services.host.service<IndividualChecks>("individual");
    const checks =
      !review || missing.length || (origin?.allowed && !origin.allowed.includes("keelbay_individual_review"))
        ? []
        : (resources?.filter((r) => r.module === "individual" && review.hasVerifier(r.version)) ??
          review.suppliedChecks({ ...this.access.scope(w, s, a), query: "" }, a.assignee.epoch, SUPPLY_LIMIT));
    const tables =
      !missing.length && (!origin?.allowed || origin.allowed.includes("keelbay_work_open")) && hasDelimitedInput(a.inputs);
    return submissionGuidance(w.workId, s, a, missing, {
      blindDigest:
        s.reviewMode === "blind" ? blindDraftPort(this.services.host)?.open(w, s)?.digest : undefined,
      inline,
      uploads,
      tables,
      ...reviewFields(this.access.rules(w), w, s, a),
      checks,
    });
  }

  private latestNotification(workId: string): WorkNotificationRecord | undefined {
    let latest: WorkNotificationRecord | undefined;
    for (const rec of this.services.notifications.values()) {
      if (rec.workId !== workId) continue;
      if (
        !latest ||
        rec.createdAt > latest.createdAt ||
        (rec.createdAt === latest.createdAt && (rec.revision > latest.revision || rec.key > latest.key))
      ) {
        latest = rec;
      }
    }
    return latest;
  }

  deriveForWork(w: Work) {
    const p = this.progress(w, true);
    return { derived: p.derived, steps: p.steps };
  }

  /** Single authoritative per-actor progress & decision projection shared with HandoffBrief and AuditProjection. */
  audienceProgress(actor: string, w: Work) {
    return this.participantProgress(actor, w);
  }

  private progress(w: Work, owner: boolean) {
    const steps = w.steps.map((step) => {
      const releases = this.services.releases.inspect(w, step);
      const attempt = active(w, step);
      const status = this.access.stepState(w, step, releases);
      const delivery = attempt ? this.access.delivery(attempt) : undefined;
      const reason = status === "held" ? delivery?.reason : undefined;
      const limit = isTraceLimit(reason) ? reason : undefined;
      const verification = this.access.verification(w, step);
      const canLocalRetry =
        step.effect === "local" &&
        w.control === "active" &&
        w.attempts.length < MAX_ATTEMPTS &&
        !!this.access.authorized(w, step, false) &&
        !this.access.assignmentBlock(w, step);
      const needsAttestation = verification.some((v) => v.needsAttestation && v.outcome !== "passed");
      const blocker = deriveStepBlocker(w, step, attempt, status, delivery, limit, {
        canLocalRetry,
        needsAttestation,
      });
      return { step, attempt, releases, status, limit, verification, delivery, blocker };
    });
    const complete = steps.length > 0 && steps.every((s) => s.status === "delivered");
    const acceptanceHistory = this.services.acceptance.history(w, complete);
    const activeAcceptance = acceptanceHistory.find((a) => a.status === "active");
    const suspendedAcceptance = !activeAcceptance
      ? acceptanceHistory.find((a) => a.status === "suspended" && a.workRevision === w.revision)
      : undefined;
    const acceptances = owner ? acceptanceHistory : undefined;
    const accepted = owner ? activeAcceptance : undefined;
    const effectiveAccepted = Boolean(activeAcceptance);
    const activeAcceptanceId = activeAcceptance?.id;
    const acceptanceStatus: "active" | "suspended" | "none" = activeAcceptance
      ? "active"
      : suspendedAcceptance
        ? "suspended"
        : "none";
    const waiting = !!waitingForUser(w, this.services.host);
    const canClarify = waiting ? this.access.canClarify(w, steps) : false;
    const reviewBlocked = Boolean(reviewBlock(this.services.host, w, this.access.rules(w)));
    const derived = deriveCurrentRevisionDelivery(w, {
      steps,
      rules: this.access.rules(w),
      waitingForUser: waiting,
      canClarify,
      effectiveAccepted,
      reviewBlocked,
      needsRelease: (s) => this.access.needsRelease(w, s),
    });
    const coordinatorStatus = deriveCoordinatorAvailability(
      this.services.host,
      this.services.host.bus,
      this.access,
      w,
    );
    const blockedSteps = steps.flatMap((s) => (s.blocker ? [s.blocker] : []));
    const latestNotif = owner ? this.latestNotification(w.workId) : undefined;
    const currentNotif =
      owner && derived.deliveryId
        ? this.services.notifications.get(deliveryNotificationKey("user", derived.deliveryId, "work_delivered"))
        : undefined;
    const lastDeliveryId = latestNotif?.deliveryId;
    const lastDeliveryRevision = latestNotif?.revision;
    const lastDeliveryStatus = latestNotif ? deriveNotificationStatus(latestNotif, w, derived, steps) : undefined;
    const unreadDelivery = Boolean(currentNotif && !currentNotif.readAt && derived.state === "delivered");
    return {
      steps,
      acceptances,
      accepted,
      effectiveAccepted,
      activeAcceptanceId,
      acceptanceStatus,
      waiting,
      canClarify,
      reviewBlocked,
      state: derived.state,
      derived,
      coordinatorStatus,
      blockedSteps,
      lastDeliveryId,
      lastDeliveryRevision,
      lastDeliveryStatus,
      unreadDelivery,
    };
  }

  private overview(w: Work, data: ReturnType<WorkViews["participantProgress"]>): WorkProgress {
    const steps = data.steps.map(({ step, status, limit }) => ({
      sessionId: step.assignee.sessionId,
      epoch: step.assignee.epoch,
      status,
      ...(limit ? { limit } : {}),
    }));
    const { workId, revision, owner } = w;
    return {
      workId,
      revision,
      owner,
      state: data.state,
      steps,
      stamp: digest([
        revision,
        w.log.length,
        owner,
        data.state,
        effectiveCompletionPolicy(w),
        data.derived.deliveryId,
        data.lastDeliveryStatus,
        data.unreadDelivery,
        data.coordinatorStatus?.available,
        data.coordinatorStatus?.reason,
        data.blockedSteps,
        steps,
        this.access.owns(w.owner, w),
        steps.map((s) => this.services.host.bus.sessions.get(s.sessionId)?.bindingEpoch ?? 1),
        data.accepted?.id,
        data.steps.map(({ releases }) => releases?.states),
      ]),
    };
  }

  // Only for paired owner views. A live view must
  // never invoke work_get, even when the results are already available.
  roomQuestions() {
    return this.services.questions.rooms(
      this.services.records,
      (w) => this.participantProgress("user", w).userDecision === "answer",
    );
  }

  roomDeliveries(): RoomDeliveries | undefined {
    const candidateIds = this.services.deliveries.ids();
    if (!candidateIds.size) return undefined;
    const rooms: RoomDeliveries = Object.create(null);
    for (const workId of candidateIds) {
      const w = this.services.records.get(workId);
      if (!w) continue;
      const p = this.progress(w, true);
      if (p.state !== "delivered" || !p.derived.deliveryId) continue;
      const prior = rooms[w.roomId];
      const unread = p.unreadDelivery ? 1 : 0;
      const verified = p.derived.verification.state === "passed";
      if (!prior) {
        rooms[w.roomId] = {
          count: 1,
          unreadCount: unread,
          workId: w.workId,
          deliveryId: p.derived.deliveryId,
          headline: workDisplayTitle(w),
          verified,
        };
      } else {
        rooms[w.roomId] = {
          count: prior.count + 1,
          unreadCount: prior.unreadCount + unread,
          verified: Boolean(prior.verified && verified),
        };
      }
    }
    return Object.keys(rooms).length ? rooms : undefined;
  }

  ownerProgress(workId: string): WorkProgress | undefined {
    const w = this.services.records.get(workId);
    if (w) return this.overview(w, this.participantProgress("user", w));
  }

  // Lists and details use identical roles, step visibility and human
  // decisions. Only a detail request builds input and approval previews.
  private participantProgress(actor: string, w: Work) {
    const owner = this.access.owns(actor, w);
    const progress = this.progress(w, owner);
    const { accepted } = progress;
    // Single authoritative blind-reader projection (MCA-B2V2-P1-1 / Codex pg-v3-0842):
    // for non-owner callers before work acceptance, conceal peer `reviewMode === "blind"` step outcomes
    // (unsubmitted / confirmed / changeRequests / reviewGap) while preserving real execution state,
    // self-seat status, owner/user views, and any co-existing visible/non-blind blockers across
    // work_get, work_list, audit_projection, handoff_brief, and aside_ask.
    const hasConcealedBlindSeat =
      !owner &&
      !progress.effectiveAccepted &&
      progress.steps.some(({ step }) => step.reviewMode === "blind" && step.assignee.sessionId !== actor);
    const projectedAllSteps = hasConcealedBlindSeat
      ? progress.steps.map((entry) =>
          entry.step.reviewMode === "blind" && entry.step.assignee.sessionId !== actor
            ? {
                ...entry,
                status: "assignment_sent",
                attempt: entry.attempt
                  ? {
                      ...entry.attempt,
                      items: undefined,
                      changeRequests: undefined,
                      reviewGap: undefined,
                      review: undefined,
                    }
                  : undefined,
                blocker: undefined,
                limit: undefined,
              }
            : entry,
        )
      : progress.steps;
    const derived = hasConcealedBlindSeat
      ? deriveCurrentRevisionDelivery(w, {
          steps: projectedAllSteps,
          rules: this.access.rules(w),
          waitingForUser: progress.waiting,
          canClarify: progress.canClarify,
          effectiveAccepted: progress.effectiveAccepted,
          reviewBlocked: progress.reviewBlocked,
          needsRelease: (s) => this.access.needsRelease(w, s),
        })
      : progress.derived;
    const state = derived.state;
    const blockedSteps = hasConcealedBlindSeat
      ? projectedAllSteps.flatMap((s) => (s.blocker ? [s.blocker] : []))
      : progress.blockedSteps;
    const steps = owner
      ? progress.steps
      : progress.steps.filter(({ step, attempt }) => attempt && this.access.assigned(actor, w, step));
    // Derive human decisions from the same live grant and step states as execution.
    // Never persist a second inbox or ask the human to perform a coordinator's review.
    const decision = (): WorkSummary["userDecision"] => {
      if (actor !== "user" || w.control !== "active" || accepted || state === "module_unavailable") return;
      // A suspended adoption still seals this version. Another acceptance
      // or start would be rejected, even when access to a dependency changed.
      if (progress.acceptances?.some((a) => a.status === "suspended")) return;
      if (state === "delivered") return;
      if (state === "awaiting_answer") return "answer";
      if (waitingForUser(w, this.services.host)) return this.access.hasCapability(w, "delegate") ? undefined : "access";
      if (state === "awaiting_release") return "release";
      if (state === "awaiting_acceptance") {
        const policy = effectiveCompletionPolicy(w);
        if (w.owner === "user" || policy === "owner_acceptance") return "accept";
        if (this.access.canProxyAccept(w)) {
          return progress.coordinatorStatus?.available === false ? "takeover" : undefined;
        }
        return "accept";
      }
      if (steps.some((s) => s.status === "permission_changed")) return "access";
      if (steps.some((s) => s.limit)) return "limits";
      const missing = steps.filter((s) => s.status === "awaiting_submission");
      if (missing.some((s) => s.attempt?.turnEnded?.outcome === "authentication_required")) return "signIn";
      if (missing.some((s) => s.attempt?.turnEnded?.outcome === "approval_required")) return "submission";
      if (
        steps.some(
          (s) => s.status === "verification_blocked" && this.access.verification(w, s.step).some((v) => v.needsAttestation),
        )
      )
        return "verify";
      if (w.owner !== "user") {
        const coordinatorNeedsToAct =
          steps.some((s) => s.status === "awaiting_review" || s.status === "needs_recheck") ||
          (steps.some((s) => s.status === "ready") && !this.access.canAutoDispatch(w)) ||
          Boolean(currentQuestion(w, this.services.host)?.answer);
        if (coordinatorNeedsToAct && progress.coordinatorStatus?.available === false) return "takeover";
        return;
      }
      if (steps.some((s) => ["awaiting_submission", "failed", "cancelled"].includes(s.status))) return "missing";
      if (steps.some((s) => s.status === "awaiting_review")) return "review";
      if (steps.some((s) => s.status === "ready") && !this.access.canAutoDispatch(w)) return "start";
    };
    const userDecision = decision();
    const nextActor = (): WorkSummary["nextActor"] => {
      if (state === "completed" || state === "cancelled" || state === "paused" || state === "delivered") return "none";
      if (userDecision) return "user";
      if (state === "awaiting_answer" || state === "awaiting_release") return "user";
      if (state === "awaiting_acceptance") {
        return w.owner === "user" || !this.access.canProxyAccept(w) ? "user" : "coordinator";
      }
      if (
        (hasConcealedBlindSeat && state === "working") ||
        steps.some((s) =>
          ["assignment_sent", "dispatching", "queued", "held", "pending", "uncertain"].includes(s.status),
        )
      ) {
        return "worker";
      }
      if (w.owner !== "user") return "coordinator";
      return "user";
    };
    return { ...progress, state, derived, blockedSteps, steps, owner, userDecision, nextActor: nextActor() };
  }

  recovery(w: Work, s: Step, status: string) {
    if (w.attempts.length >= MAX_ATTEMPTS || this.services.acceptance.sealed(w) || waitingForUser(w, this.services.host)) return;
    return recoveryOptions(this.services.host, w, s, status, this.access.rules(w), {
      needsRelease: (step) => this.access.needsRelease(w, step),
      canReceive: (step) => {
        const trial = { ...w, steps: w.steps.map((old) => (old.id === step.id ? { ...step, current: undefined } : old)) };
        if (!this.access.boundaryCurrent(trial, { ...step, current: undefined })) return false;
        if (!this.access.authorized(w, step, false) || this.access.assignmentBlock(w, step)) return false;
        const inputs = this.access.ready(w, step);
        if (!inputs) return false;
        // A previously read private source travels with the result. Do not
        // offer a worker whose result already cannot reach its known readers.
        const parents = this.access.resultResources(w, step, inputs);
        return (
          !parents.length ||
          [...this.access.recipients(w, step.id)].every((reader) =>
            this.services.host.allowedParents(reader, parents, w.roomId),
          )
        );
      },
    });
  }

  approval(w: Work, s: Step, status: string) {
    if (
      !this.access.needsRelease(w, s) ||
      (!(status === "awaiting_review" && active(w, s)?.reviewGap) &&
        !["awaiting_submission", "awaiting_release", "rejected", "failed", "cancelled"].includes(status))
    )
      return;
    const inputs = this.access.ready(w, s);
    if (inputs) return { digest: this.access.releaseKey(w, s, inputs), inputs };
  }

  view(actor: string, workId: string) {
    const w = this.access.find(workId, actor);
    const progress = this.participantProgress(actor, w);
    const { state, accepted, acceptances, owner } = progress;
    const roomPaused = !!this.services.host.bus.roomState.get(w.roomId)?.paused;
    const sealed = !!this.services.acceptance.sealed(w);
    const waiting = !!waitingForUser(w, this.services.host);
    const rules = this.access.rules(w);
    const hasReviewGapBlock = progress.steps.some(
      (st) => st.status === "awaiting_review" && (Boolean(st.attempt?.reviewGap) || Boolean(st.attempt?.changeRequests?.length)),
    );
    const steps = progress.steps.map(({ step: s, attempt: a, status, releases, limit, blocker }) => {
      const review = actor === "user" ? this.approval(w, s, status) : undefined;
      const feedback = feedbackView(w, a);
      return {
        ...s,
        status,
        ...(limit ? { limit } : {}),
        ...(owner && blocker ? { blocker } : {}),
        ...(owner && status === "permission_changed" && this.access.assignmentBlock(w, s) === "upload_unavailable"
          ? { uploadUnavailable: true }
          : {}),
        // The owner can return a local result even after review or delivery.
        // Identify the exact attempt. Dispatch rechecks the revision and admission.
        ...((status !== "delivered" || !hasReviewGapBlock) &&
        canCorrectStep(actor, w, s, a, status, this.access, roomPaused, sealed, waiting, rules)
          ? { correction: { stepId: s.id, retryOf: a!.id } }
          : {}),
        ...(actor === "user" && status === "verification_blocked" && shared(s).length
          ? {
              pendingReports: shared(s).flatMap((link) => {
                const item = this.services.releases.input(w, s, link)?.item;
                return item?.report ? [releases?.describe(item) ?? item] : [];
              }),
            }
          : {}),
        ...(owner ? { verification: this.access.verification(w, s) } : {}),
        ...(owner && actor !== "user" && status === "awaiting_submission" && a?.turnEnded
          ? { missingResult: missingResult(a.turnEnded.outcome, s).instruction }
          : {}),
        ...(feedback ? { reviewNotes: feedback.reviewNotes } : {}),
        attempt:
          a && (feedback || releases)
            ? {
                ...a,
                ...(feedback ? { redo: feedback.redo } : {}),
                ...(releases ? { inputs: a.inputs.map(releases.describe) } : {}),
              }
            : a,
        delivery: a && this.access.delivery(a),
        ...(review
          ? {
              release: {
                digest: review.digest,
                inputs: review.inputs.map((item) =>
                  item.attachment
                    ? { ...item, reviewSource: { workId, stepId: s.id, reviewedInputDigest: review.digest, ref: item.ref } }
                    : (releases?.forApproval(item) ?? item),
                ),
              },
            }
          : {}),
      };
    });
    if (!owner) {
      return {
        workId,
        revision: w.revision,
        roomId: w.roomId,
        ...(w.project ? { project: w.project } : {}),
        ...(w.completionPolicy ? { completionPolicy: w.completionPolicy } : {}),
        ...(w.title ? { title: w.title } : {}),
        objective: w.objective,
        state,
        steps: steps.map((s) => {
          const allowed =
            w.control === "active" &&
            !["stale", "needs_recheck", "module_unavailable", "permission_changed"].includes(s.status) &&
            !!s.attempt &&
            this.access.authorizedForAttempt(w, s, s.attempt) &&
            ["submitted", "uncertain", "dispatching"].includes(s.delivery?.state ?? "");
          return allowed
            ? s
            : {
                id: s.id,
                status: s.status,
                assignee: s.assignee,
                revision: s.revision,
                title: s.title,
                produces: s.produces,
                current: s.current,
                attempt: undefined,
              };
        }),
      };
    }
    const { requests, questions, ...details } = w;
    const question = currentQuestion(w, this.services.host);
    const suspended = !!progress.acceptances?.some((a) => a.status === "suspended");
    const allowSelection =
      progress.userDecision === "accept" || (state === "delivered" && !accepted && !suspended);
    const revisionMode = !w.rule ? "revise" : w.rule.module === "plan" ? "plan_set" : "unsupported";
    return {
      ...details,
      ...(actor === "user"
        ? {
            ...(revisionMode === "revise" && w.owner === "user" && w.steps.length === 1
              ? { revisionSpec: stepSpec(w.steps[0]!) } : {}),
            ...(questions ? { questions } : {}),
            ...(accepted ? { candidateChoices: this.access.rules(w)?.choices?.(w) } : {}),
            ...(allowSelection ? { selection: acceptanceSelection(w, this.services.host) } : {}),
          }
        : question && this.access.canClarify(w, steps)
          ? { clarification: question }
          : {}),
      steps,
      state,
      ...(progress.derived.deliveryId ? { deliveryId: progress.derived.deliveryId } : {}),
      ...(progress.lastDeliveryId ? { lastDeliveryId: progress.lastDeliveryId } : {}),
      ...(progress.lastDeliveryRevision !== undefined ? { lastDeliveryRevision: progress.lastDeliveryRevision } : {}),
      ...(progress.lastDeliveryStatus ? { lastDeliveryStatus: progress.lastDeliveryStatus } : {}),
      ...(progress.unreadDelivery ? { unreadDelivery: true } : {}),
      nextActor: progress.nextActor,
      ...(progress.coordinatorStatus ? { coordinatorStatus: progress.coordinatorStatus } : {}),
      verification: progress.derived.verification,
      ...(progress.blockedSteps.length ? { blockedSteps: progress.blockedSteps } : {}),
      revisionMode,
      accepted,
      acceptances,
      userDecision: progress.userDecision,
      ...(actor === "user"
        ? { ownerCurrent: this.access.owns(w.owner, w), progressStamp: this.overview(w, progress).stamp }
        : {}),
    };
  }

  // Listing a room request grants no authority over the work it prompted.
  // Recheck the original instead of copying a private agent objective.
  private roomSummary(actor: string, w: Work) {
    const ref = w.roomRequest;
    if (!ref || !this.access.hasCapability(w, "delegate") || !this.access.canReadInstructions(actor, w, w)) return;
    if (w.steps.some((s) => shared(s).some((link) => !this.services.host.allowedParents(actor, [link.releaseId], w.roomId))))
      return;
    const post = this.services.host.sourceMessage(ref.messageId);
    if (
      !post ||
      post.revision !== ref.revision ||
      post.conversationId !== w.roomId ||
      !this.services.host.canReadMessage(actor, post) ||
      !this.services.host.canReadMessage(w.owner, post)
    )
      return;
    const text = post.parts.find((part) => "text" in part)?.text;
    const ownerAlias = this.services.host.bus.sessions.get(w.owner)?.alias;
    if (!text || !ownerAlias) return;
    const preview = excerpt(text, 160);
    const truncated = preview.length < text.length;
    const locator = truncated ? this.services.host.service<Context>("context")?.roomReference(actor, post) : undefined;
    return {
      access: "summary" as const,
      workId: w.workId,
      owner: w.owner,
      ownerAlias,
      state: this.progress(w, false).state,
      request: {
        ...ref,
        excerpt: preview,
        ...(truncated ? { truncated: true } : {}),
        ...(locator ? { ref: locator } : {}),
      },
    };
  }

  private summary(actor: string, w: Work, origins?: Set<string>) {
    const { workId, title, objective, revision } = w;
    const progress = this.participantProgress(actor, w);
    const { owner, state, steps, acceptances, userDecision } = progress;
    if (!owner && origins) for (const source of this.visibleInstructions(w, actor)) origins.add(source);
    const row = {
      workId,
      ...(title ? { title } : {}),
      objective,
      revision,
      state,
      steps: steps.map(({ step, status, limit }) => ({ id: step.id, status, ...(limit ? { limit } : {}) })),
    };
    const decision = acceptances?.at(-1);
    return { row, userDecision, decision, progress };
  }

  ownerSummary(w: Work): WorkSummary {
    const { row, userDecision, decision, progress } = this.summary("user", w);
    return {
      ...row,
      roomId: w.roomId,
      owner: w.owner,
      ownerCurrent: this.access.owns(w.owner, w),
      ...(w.completionPolicy ? { completionPolicy: w.completionPolicy } : {}),
      ...(progress.derived.deliveryId ? { deliveryId: progress.derived.deliveryId } : {}),
      ...(progress.lastDeliveryId ? { lastDeliveryId: progress.lastDeliveryId } : {}),
      ...(progress.lastDeliveryRevision !== undefined ? { lastDeliveryRevision: progress.lastDeliveryRevision } : {}),
      ...(progress.lastDeliveryStatus ? { lastDeliveryStatus: progress.lastDeliveryStatus } : {}),
      ...(progress.unreadDelivery ? { unreadDelivery: true } : {}),
      nextActor: progress.nextActor,
      ...(progress.coordinatorStatus ? { coordinatorStatus: progress.coordinatorStatus } : {}),
      verification: progress.derived.verification,
      ...(progress.blockedSteps.length ? { blockedSteps: progress.blockedSteps } : {}),
      updatedAt: w.log.at(-1)?.at,
      userDecision,
      lastAcceptance: decision?.status,
      lastAcceptanceRevision: decision?.workRevision,
    };
  }

  list(actor: string, roomId?: string, includeRoom = false, beforeWorkId?: string) {
    requireThat(roomId || actor === "user", "room_required", 403);
    requireThat(!beforeWorkId || includeRoom, "before_requires_room_discovery", 422);
    const origins = new Set<string>();
    const candidates = [...this.services.records.values()].filter((w) => !roomId || w.roomId === roomId);
    // The opt-in room view must survive rehydration and concurrent inserts.
    // A missing, hidden or out-of-room anchor has the same response.
    if (includeRoom)
      candidates.sort((a, b) => (b.log[0]?.at ?? "").localeCompare(a.log[0]?.at ?? "") || b.workId.localeCompare(a.workId));
    else candidates.reverse();
    const access = (w: Work) => {
      if (!this.access.visible(actor, w)) return includeRoom ? this.roomSummary(actor, w) : undefined;
      if (!this.access.owns(actor, w) || this.access.canReadInstructions(actor, w, w)) return "participant" as const;
    };
    let start = 0;
    if (beforeWorkId) {
      const anchor = candidates.findIndex((w) => w.workId === beforeWorkId);
      const w = candidates[anchor];
      requireThat(w && access(w), "unavailable", 404);
      start = anchor + 1;
    }
    const WIRE_BUDGET = 14 * 1024;
    const result = [];
    let usedBytes = 2; // "[]"
    for (let i = start; i < candidates.length; i++) {
      const rowOrigins = new Set<string>();
      const candidate = candidates[i]!;
      const scope = access(candidate);
      const entry =
        scope !== "participant"
          ? scope
          : actor === "user"
            ? this.ownerSummary(candidate)
            : this.summary(actor, candidate, rowOrigins).row;
      if (!entry) continue;
      const entryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8") + (result.length > 0 ? 1 : 0);
      if (result.length > 0 && usedBytes + entryBytes > WIRE_BUDGET) break;
      result.push(entry);
      usedBytes += entryBytes;
      for (const source of rowOrigins) origins.add(source);
      if (includeRoom && result.length === ROOM_PAGE_SIZE) break;
    }
    if (origins.size) this.services.host.inherit(actor, origins, "work_list");
    return result;
  }

  visibleInstructions(w: Work, actor: string, assignment?: string) {
    return w.steps.flatMap((s) =>
      (!assignment || s.current === assignment) && this.access.assigned(actor, w, s) ? (s.instructionOrigins ?? []) : [],
    );
  }

  coordinatorGuidance(actor: string, w: Work) {
    const view = this.view(actor, w.workId);
    if (view.state === "delivered")
      return {
        state: view.state,
        guidance:
          "This bounded local work is delivered to the user. No acceptance call is required. Summarize the delivered outcome concisely with keelbay_send, notify=false.",
      };
    if (view.state === "completed")
      return {
        state: view.state,
        guidance:
          "This work is already accepted and completed. Do not repeat assignments or call keelbay_work_accept.",
      };
    if (view.state === "awaiting_release")
      return {
        state: view.state,
        guidance:
          "A step has external or unconfirmed effects. It needs the user's approval in Work. Do not dispatch, change its scope or start a duplicate to bypass approval. Report the pending approval and stop.",
      };
    if (view.steps.some((s) => "limit" in s && s.limit))
      return {
        state: view.state,
        guidance:
          "An assignment is held at a room limit. Ask the owner to review this room’s limits in Work. Do not poll, start a duplicate, or claim the held step has started.",
      };
    const waiting =
      view.state === "working" &&
      view.steps.some((s) => s.attempt && !s.attempt.items) &&
      !view.steps.some((s) => s.status === "awaiting_review" || s.status === "ready");
    const guidance = waiting
      ? "End this turn. Keelbay will return results. Do not poll, repeat assignments or send a final answer while work is pending."
      : view.state === "awaiting_acceptance" && effectiveCompletionPolicy(w) === "owner_acceptance"
        ? "Report what was delivered and note that final acceptance belongs to the human owner. Do not call keelbay_work_accept or claim acceptance."
        : view.state === "awaiting_acceptance" && !this.access.canProxyAccept(w)
          ? "Report what was delivered and what remains for the user's acceptance. Do not claim acceptance."
          : "Read keelbay_work_get now for the current steps and actions. No further return is guaranteed. Resolve any local review or repair within your authorization. Leave human approvals to the user.";
    return { state: view.state, guidance };
  }
}
