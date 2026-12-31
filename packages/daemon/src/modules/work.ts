import type { RoomAutoImpact, UnitOfWork } from "@keelbay/core";
import { WorkResults } from "./work-results.js";
import { WorkInputs } from "./work-inputs.js";
import { WorkHistory, historyRef } from "./work-history.js";
import { WorkEvidence } from "./work-evidence.js";
import { WorkReleases, shared } from "./work-releases.js";
import { WorkAcceptance } from "./work-acceptance.js";
import { Publications } from "./publications.js";
import { WorkDispatch } from "./work-dispatch.js";
import { QuestionIndex } from "./work-clarification.js";
import { ActiveDeliveryIndex, type WorkNotificationRecord } from "./work-delivery.js";
import { type Host, type Plugin, requireThat } from "./host.js";
import { planAutoDispatchOrigin } from "./plan.js";
import { active, type Attempt, type Evidence, type Work } from "./model.js";
import { WorkAccess } from "./work-access.js";
import { WorkViews } from "./work-views.js";
import { WorkLifecycle } from "./work-lifecycle.js";
import { WorkCommands } from "./work-commands.js";
import { WorkReader } from "./work-reader.js";
import { WorkTools } from "./work-tools.js";
import { WorktreeRegistry } from "./worktree.js";
import { AsideService } from "./aside.js";
import { HandoffBriefService } from "./handoff-brief.js";
import { AuditProjectionService } from "./audit-projection.js";
import { TraceGraphService } from "./trace-graph.js";

export class WorkService {
  private readonly access: WorkAccess;
  private readonly views: WorkViews;
  private readonly lifecycle: WorkLifecycle;
  private readonly commands: WorkCommands;
  private readonly reader: WorkReader;
  private readonly tools: WorkTools;
  readonly nativeConsent: WorkAccess["nativeConsent"];
  readonly assignmentHints: WorkAccess["assignmentHints"];
  readonly assignmentOmissions: WorkAccess["assignmentOmissions"];
  readonly canReadWork: WorkAccess["canReadWork"];
  readonly readableSteps: WorkAccess["readableSteps"];
  readonly canReadAttempt: WorkAccess["canReadAttempt"];
  readonly canReadOutputItem: WorkAccess["canReadOutputItem"];
  readonly owns: WorkAccess["owns"];

  /** Single-authority live gate mirroring `keelbay_work_open` for Work-bound files (`v1.1.1-check`). */
  canOpenWorkFile(actor: string, w: Work, a: Attempt, item: Evidence): boolean {
    return this.access.canOpenWorkFile(actor, w, a, item);
  }
  readonly roomQuestions: WorkViews["roomQuestions"];
  readonly roomDeliveries: WorkViews["roomDeliveries"];
  readonly ownerProgress: WorkViews["ownerProgress"];
  readonly view: WorkViews["view"];
  readonly list: WorkViews["list"];
  readonly preflight: WorkLifecycle["preflight"];
  readonly admit: WorkLifecycle["admit"];
  readonly turnEnded: WorkLifecycle["turnEnded"];
  readonly recover: WorkLifecycle["recover"];
  readonly define: WorkCommands["define"];
  readonly mutate: WorkCommands["mutate"];
  readonly reviewText: WorkReader["reviewText"];
  readonly resourceScope: WorkReader["resourceScope"];
  readonly learningTrace: WorkReader["learningTrace"];
  readonly register: WorkTools["register"];

  private readonly questions = new QuestionIndex();
  private readonly deliveries = new ActiveDeliveryIndex();
  private readonly dispatch: WorkDispatch;
  private readonly publications: Publications;
  private readonly inputs: WorkInputs;
  readonly previewInputs: WorkInputs["preview"];
  readonly history: WorkHistory;
  readonly evidence: WorkEvidence;
  readonly results: WorkResults;
  readonly acceptance: WorkAcceptance;
  readonly worktrees: WorktreeRegistry;
  readonly aside: AsideService;
  readonly handoffBrief: HandoffBriefService;
  readonly auditProjection: AuditProjectionService;
  readonly traceGraph: TraceGraphService;
  private readonly releases: WorkReleases;
  // One current dependency projection, shared by withdrawal and access review.
  // A plan can already require a resource without anyone having read it.
  private affected(references: ReadonlySet<string>) {
    const affected: { workId: string; stepId: string }[] = [];
    const linked = (ids?: readonly string[]) => ids?.some((id) => references.has(id));
    for (const w of this.records.values()) {
      const rule = linked(this.access.rules(w)?.resourceRefs?.(w));
      for (const s of w.steps) {
        const a = active(w, s);
        if (
          rule ||
          shared(s).some((v) => references.has(v.releaseId)) ||
          linked(s.requiredResources) ||
          linked(s.instructionOrigins) ||
          (a && references.has(historyRef(a.id))) ||
          [...(a?.inputs ?? []), ...(a?.items ?? []), ...(a?.pendingResult?.items ?? [])].some((i) => linked(i.resources))
        )
          affected.push({ workId: w.workId, stepId: s.id });
      }
    }
    return affected;
  }
  accessDependencies(references: ReadonlySet<string>, release?: string) {
    if (release) requireThat(this.releases.has(release), "unavailable", 404);
    const ids = new Set(this.affected(references).map((d) => d.workId));
    return [...ids].sort().map((id) => {
      const w = this.records.get(id)!;
      return { workId: id, roomId: w.roomId, createdAt: w.log[0]?.at, revision: w.revision };
    });
  }
  autoImpact(roomId: string, sessionIds?: readonly string[]): RoomAutoImpact {
    return this.host.withinRead(() => {
      const filter = sessionIds ? new Set(sessionIds) : undefined;
      const activePresetId = this.host.activeRoomAutoPresetId(roomId);
      let affectedActiveWorkCount = 0;
      let unsentAutoAttemptCount = 0;
      let inFlightSentAttemptCount = 0;
      let deliveredWorkCount = 0;
      let completedWorkCount = 0;
      let awaitingAcceptanceCount = 0;
      for (const w of this.records.values()) {
        if (w.roomId !== roomId) continue;
        const planOrigin = w.rule?.module === "plan" ? planAutoDispatchOrigin(w) : undefined;
        const inheritsActiveRoomPreset = Boolean(
          w.owner === "user" &&
            planOrigin?.source === "room_default" &&
            activePresetId &&
            planOrigin.presetId === activePresetId,
        );
        const ownerMatches = (!filter || filter.has(w.owner)) && w.owner !== "user" &&
          this.access.hasCapability(w, "delegate");
        if (!ownerMatches && !inheritsActiveRoomPreset) continue;
        const state = this.views.ownerProgress(w.workId)?.state;
        if (state === "completed") {
          completedWorkCount++;
          continue;
        }
        if (state === "delivered") {
          deliveredWorkCount++;
          continue;
        }
        if (state === "awaiting_acceptance") {
          awaitingAcceptanceCount++;
          continue;
        }
        if (w.control !== "active" || this.acceptance.sealed(w)) continue;
        const isAutoWork = this.access.canAutoDispatch(w);
        let workHasPendingAuto = false;
        for (const s of w.steps) {
          const a = active(w, s);
          if (!a) {
            if (isAutoWork) {
              unsentAutoAttemptCount++;
              workHasPendingAuto = true;
            }
            continue;
          }
          if (a.items || a.pendingResult) continue;
          if (this.access.wasSent(a)) {
            inFlightSentAttemptCount++;
          } else if (a.automatic) {
            unsentAutoAttemptCount++;
            workHasPendingAuto = true;
          }
        }
        if (isAutoWork || workHasPendingAuto) affectedActiveWorkCount++;
      }
      return {
        affectedActiveWorkCount,
        unsentAutoAttemptCount,
        inFlightSentAttemptCount,
        deliveredWorkCount,
        completedWorkCount,
        awaitingAcceptanceCount,
      };
    });
  }
  historicalPresetWorkCounts(roomId: string): Record<string, number> {
    return this.host.withinRead(() => {
      const counts: Record<string, number> = Object.create(null);
      for (const w of this.records.values()) {
        if (w.roomId !== roomId || w.control === "cancelled" || w.owner === "user") continue;
        if (this.access.hasPresetRetiredDelegate(w)) {
          counts[w.owner] = (counts[w.owner] ?? 0) + 1;
        }
      }
      return counts;
    });
  }
  private readonly records: Map<string, Work>;
  private readonly notifications: Map<string, WorkNotificationRecord>;
  private readonly requests = new Map<string, string>();

  get(workId: string): Work | undefined {
    return this.records.get(workId);
  }

  retrackDeliveries(tx: UnitOfWork, workIds: readonly string[]) {
    for (const wid of workIds) {
      const w = this.records.get(wid);
      if (w) this.deliveries.track(w, tx, Boolean(this.acceptance.sealed(w)));
    }
  }

  constructor(private readonly host: Host) {
    this.dispatch = new WorkDispatch(host, {
      sealed: (w) => !!this.acceptance.sealed(w),
      isDelivered: (w) => this.lifecycle.isDelivered(w),
      pending: (w, a) => !!this.lifecycle.pending(w, a),
      canNotify: (w, a, missing) => this.lifecycle.canNotify(w, a, missing),
      canResume: (w) => this.access.canResume(w),
    });
    this.publications = new Publications(host);
    this.history = new WorkHistory(host);
    this.evidence = new WorkEvidence(host, this.publications);
    this.records = host.store.records<Work>("work");
    this.notifications = host.store.records<WorkNotificationRecord>("work.notifications");
    this.acceptance = new WorkAcceptance(host, this.records, {
      owns: (actor, w) => this.access.owns(actor, w),
      complete: (w) => w.steps.every((s) => this.access.stepState(w, s) === "delivered"),
      needsRelease: (w, s) => this.access.needsRelease(w, s),
      verificationIds: (w, s) => this.access.verification(w, s).map((v) => v.id),
    });
    this.releases = new WorkReleases(host, this.records, this.publications, this.acceptance, (refs) => this.affected(refs));
    this.results = new WorkResults(
      host,
      this.records,
      this.releases,
      this.publications,
      (w) => this.acceptance.adopted(w),
      (w) => this.access.rules(w)?.choices?.(w),
      (w) => this.views.deriveForWork(w).derived,
    );
    this.inputs = new WorkInputs(host, this.publications, this.releases, (ref) => this.acceptance.decision(ref));
    this.previewInputs = this.inputs.preview.bind(this.inputs);
    const services = {
      host,
      history: this.history,
      inputs: this.inputs,
      releases: this.releases,
      publications: this.publications,
      records: this.records,
      acceptance: this.acceptance,
      questions: this.questions,
      deliveries: this.deliveries,
      dispatch: this.dispatch,
      requests: this.requests,
      evidence: this.evidence,
      results: this.results,
      notifications: this.notifications,
    };
    this.access = new WorkAccess(services);
    this.views = new WorkViews(services, this.access);
    this.lifecycle = new WorkLifecycle(services, this.access);
    this.commands = new WorkCommands(services, this.access, this.views, this.lifecycle);
    this.reader = new WorkReader(services, this.access, this.views, this.commands);
    this.tools = new WorkTools(services, this.access, this.views, this.lifecycle, this.commands, this.reader);
    this.worktrees = new WorktreeRegistry(host, this.records, this.acceptance);
    this.aside = new AsideService(host, this.records, this.access, this.views, this.publications, this.canOpenWorkFile.bind(this));
    this.handoffBrief = new HandoffBriefService(
      host,
      this.records,
      this.access,
      this.views,
      this.publications,
      this.acceptance,
    );
    this.auditProjection = new AuditProjectionService(
      host,
      this.records,
      this.access,
      this.views,
      this.publications,
      this.acceptance,
      this.releases,
    );
    this.traceGraph = new TraceGraphService(
      host,
      this.records,
      this.access,
      this.views,
      this.publications,
      this.acceptance,
      this.releases,
    );
    this.tools.setWorktrees(this.worktrees);
    this.nativeConsent = this.access.nativeConsent.bind(this.access);
    this.assignmentHints = this.access.assignmentHints.bind(this.access);
    this.assignmentOmissions = this.access.assignmentOmissions.bind(this.access);
    this.canReadWork = this.access.canReadWork.bind(this.access);
    this.readableSteps = this.access.readableSteps.bind(this.access);
    this.canReadAttempt = this.access.canReadAttempt.bind(this.access);
    this.canReadOutputItem = this.access.canReadOutputItem.bind(this.access);
    this.owns = this.access.owns.bind(this.access);
    this.roomQuestions = this.views.roomQuestions.bind(this.views);
    this.roomDeliveries = this.views.roomDeliveries.bind(this.views);
    this.ownerProgress = this.views.ownerProgress.bind(this.views);
    this.view = this.views.view.bind(this.views);
    this.list = this.views.list.bind(this.views);
    this.preflight = this.lifecycle.preflight.bind(this.lifecycle);
    this.admit = this.lifecycle.admit.bind(this.lifecycle);
    this.turnEnded = this.lifecycle.turnEnded.bind(this.lifecycle);
    this.recover = this.lifecycle.recover.bind(this.lifecycle);
    this.define = this.commands.define.bind(this.commands);
    this.mutate = this.commands.mutate.bind(this.commands);
    this.reviewText = this.reader.reviewText.bind(this.reader);
    this.resourceScope = this.reader.resourceScope.bind(this.reader);
    this.learningTrace = this.reader.learningTrace.bind(this.reader);
    this.register = this.tools.register.bind(this.tools);
    for (const w of this.records.values()) {
      for (const request of w.requests) this.requests.set(request.key, w.workId);
      // Earlier snapshots kept one-shot consent on the step indefinitely.
      // Existing dispatches already carry their own authorization.
      for (const step of w.steps) if (step.current || step.retained || step.recheck) delete step.approveResult;
      this.acceptance.restore(w);
      this.questions.track(w);
      this.deliveries.track(w, undefined, Boolean(this.acceptance.sealed(w)));
      this.history.track(w);
    }
  }
}

export const work: Plugin = {
  name: "work",
  requires: ["communication"],
  install(host) {
    const service = new WorkService(host);
    host.provide(service);
    const dispose = service.register();
    service.worktrees.register();
    service.aside.register();
    service.handoffBrief.register();
    service.traceGraph.register();
    service.auditProjection.register();
    // Re-track works into `ActiveDeliveryIndex` whenever an external grant/binding/message
    // change invalidates a previously sealed acceptance (`BA-V2-07`), preserving transactional rollback.
    const unsubAcceptances = host.store.acceptances.onInvalidated((tx, workIds) => {
      service.retrackDeliveries(tx, workIds);
    });
    host.guard(
      (ref, d, purpose) => service.admit(ref, d, purpose),
      (ref) => service.preflight(ref),
    );
    host.recover(async () => {
      await service.worktrees.reconcileStaleRemovals();
      await service.recover();
    });
    return () => {
      unsubAcceptances();
      dispose();
    };
  },
};
