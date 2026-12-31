/**
 * Learning admission gate & source-eligibility ledger (`learning/admission.ts`).
 *
 * Security & statistical invariants:
 * - Enforces live room/project/session authorization, downgrade fence sequences (`downgradeFenceSeq`),
 *   and `captureDisabledScopes` before any background learning request executes or settles.
 * - Strictly partitions eligible works between `protection` and `real_calibration` pools so
 *   calibration observations never contaminate holdout or protection samples.
 * - Fails closed on missing grants, revoked works, or expired admission eligibility.
 */
import { put, type LearningSampleEvidenceDto, type NativeEvent, type UnitOfWork } from "@keelbay/core";
import { fingerprint } from "../catalog.js";
import { messageId } from "../history-contract.js";
import { requireThat } from "../host.js";
import type { Work } from "../model.js";
import type { WorkService } from "../work.js";
import { workAuthority } from "../work-grant.js";
import type { Job } from "./background.js";
import { MIN_AA } from "./calibration-real.js";
import { canonicalWorkRoot } from "./gain-gate.js";
import { isScopeCaptureDisabled } from "./memory-capture.js";
import type { Request } from "./model-roles.js";
import type { Registry } from "./registry.js";

export type LearningPurpose =
  | "memory_capture" | "memory_maintenance" | "feedback" | "sample" | "protection" | "real_calibration" | "research" | "replay";
export type LearningPool = "protection" | "real_calibration";
export type AdmissionMode = "auto" | "manual";
export type EligibilityReason = "eligible" | "auto_capture_off" | "scope_disabled" | "legacy_unknown";

export type SourceEligibility = {
  key: string;
  sourceKind: "work_create" | "work_submit" | "work_accept" | "work_redo" | "work_lifecycle" | "message" | "native";
  entityId: string;
  autoAllowed: boolean;
  reason: EligibilityReason;
  disabledMatches?: string[];
  observedAt: string;
};

export type PoolAllocation = {
  root: string;
  workId?: string;
  pool: LearningPool;
  policy: "deterministic_hash_v1";
  assignedAt: string;
};

export type AdmissionScopes = { roomIds: string[]; projectIds: string[]; sessionIds: string[] };

export type AdmissionVerdict =
  | { allowed: true; mode: AdmissionMode; purpose: LearningPurpose; pool?: LearningPool }
  | { allowed: false; mode: AdmissionMode; purpose: LearningPurpose; code: string; detail?: string };

const uniq = (items: readonly (string | undefined)[]): string[] => [
  ...new Set(items.filter((x): x is string => typeof x === "string" && x.length > 0)),
];

const allow = (mode: AdmissionMode, purpose: LearningPurpose, pool?: LearningPool): AdmissionVerdict =>
  pool ? { allowed: true, mode, purpose, pool } : { allowed: true, mode, purpose };

const deny = (mode: AdmissionMode, purpose: LearningPurpose, code: string, detail?: string): AdmissionVerdict =>
  detail !== undefined ? { allowed: false, mode, purpose, code, detail } : { allowed: false, mode, purpose, code };

function preferredPoolForRoot(root: string): LearningPool {
  return (Number.parseInt(fingerprint(["learning_pool_partition/v1", root]).slice(0, 8), 16) & 1) === 0
    ? "protection"
    : "real_calibration";
}

function matchDisabledScopes(disabled: readonly string[] | undefined, scopes: AdmissionScopes): string[] {
  if (!disabled?.length) return [];
  const matches: string[] = [];
  for (const roomId of scopes.roomIds) if (isScopeCaptureDisabled(disabled, { roomId }))
    matches.push(`room:${roomId}`);
  for (const projectId of scopes.projectIds) if (isScopeCaptureDisabled(disabled, { projectId }))
    matches.push(`project:${projectId}`);
  for (const sessionId of scopes.sessionIds) if (isScopeCaptureDisabled(disabled, { sessionId }))
    matches.push(`session:${sessionId}`);
  return matches;
}

const LIFECYCLE_ACTIONS = new Set([
  "start", "plan_set", "revise", "dispatch", "reassign", "submit", "accept", "review", "ask", "answer", "verify",
]);
const RECHECK_EVENTS = new Set([
  "MembershipChanged", "RoomPolicyChanged", "SessionUpdated", "SessionCommunicationChanged", "SessionBindingChanged", "MessageRevised",
]);

/** Single authoritative learning admission, persisted source eligibility, live revocation check, and pool allocator. */
export class LearningAdmission {
  private readonly eligibility: Map<string, SourceEligibility>;
  private readonly allocations: Map<string, PoolAllocation>;
  private readonly autoMaintKeys: Map<string, { at: string }>;
  private readonly autoReflectKeys: Map<string, { at: string }>;
  private readonly rootToWorkId = new Map<string, string>();
  private closed = false;
  nativeKeyOf?: (ev: NativeEvent) => string;

  constructor(private readonly r: Registry) {
    const store = r.host.store;
    this.eligibility = store.records("learning.source_eligibility");
    this.allocations = store.records("learning.pool_allocations");
    this.autoMaintKeys = store.records("memory.auto_maint_keys");
    this.autoReflectKeys = store.records("learning.auto_reflect_keys");
  }

  private projectsFor(
    roomIds: readonly string[],
    sessionIds: readonly string[],
    extra: readonly (string | undefined)[] = [],
  ): string[] {
    return uniq([
      ...extra,
      ...roomIds.flatMap((rid) => this.r.context.activeProjectsForSource(rid)),
      ...sessionIds.flatMap((sid) => [
        ...this.r.context.activeProjectsForSource(sid),
        ...this.r.context.activeProjectsForSource("dm_" + sid),
      ]),
    ]);
  }

  private scopesForVersion(v: {
    scope: { kind: string; id?: string };
    readers: readonly { id: string }[];
    promotedFrom?: { projectId: string }
  }): AdmissionScopes {
    const roomIds = uniq([v.scope.kind === "room" ? v.scope.id : undefined]);
    const sessionIds = uniq([v.scope.kind === "session" ? v.scope.id : undefined, ...v.readers.map((t) => t.id)]);
    const projectIds = this.projectsFor(
      roomIds,
      sessionIds,
      [v.scope.kind === "project" ? v.scope.id : undefined, v.promotedFrom?.projectId],
    );
    return { roomIds, projectIds, sessionIds };
  }

  markAutoMaintenanceKey(tx: UnitOfWork, key: string) {
    const rec = { at: new Date().toISOString() };
    this.r.host.store.putRecord(tx, "memory.auto_maint_keys", key, rec);
    put(tx, this.autoMaintKeys, key, rec);
  }
  isAutoMaintenanceKey(key: string): boolean { return this.autoMaintKeys.has(key); }

  markAutoReflectionKey(tx: UnitOfWork, key: string) {
    const rec = { at: new Date().toISOString() };
    this.r.host.store.putRecord(tx, "learning.auto_reflect_keys", key, rec);
    put(tx, this.autoReflectKeys, key, rec);
  }
  isAutoReflectionKey(key: string): boolean { return this.autoReflectKeys.has(key); }

  workIdForRoot(root: string): string | undefined {
    const cached = this.rootToWorkId.get(root);
    const works = this.r.host.store.records<Work>("work");
    if (cached && works.has(cached)) return cached;
    for (const w of works.values()) {
      const r = canonicalWorkRoot(w.workId);
      this.rootToWorkId.set(r, w.workId);
      if (r === root) return w.workId;
    }
    return undefined;
  }
  isWorkRoot(root: string): boolean { return Boolean(this.workIdForRoot(root)); }

  private saveEligibility(rec: SourceEligibility) {
    if (this.closed || this.r.host.store.isClosed || this.eligibility.has(rec.key)) return;
    try {
      this.r.host.store.command(this.r.host.bus, (tx) => {
        if (this.eligibility.has(rec.key)) return;
        this.r.host.store.putRecord(tx, "learning.source_eligibility", rec.key, rec);
        put(tx, this.eligibility, rec.key, rec);
      });
    } catch (err) {
      this.r.runtime.recordDiag("source_eligibility_write", err);
    }
  }

  private evaluateAutoPolicyNow(scopes: AdmissionScopes): {
    autoAllowed: boolean;
    reason: EligibilityReason;
    disabledMatches?: string[]
  } {
    const p = this.r.runtime.policy;
    if (p.autoCapture !== true) return { autoAllowed: false, reason: "auto_capture_off" };
    const disabled = matchDisabledScopes(p.captureDisabledScopes, scopes);
    return disabled.length
      ? { autoAllowed: false, reason: "scope_disabled", disabledMatches: disabled }
      : { autoAllowed: true, reason: "eligible" };
  }

  scopesForWork(
    w: Work,
    extra?: {
      roomIds?: readonly (string | undefined)[];
      projectIds?: readonly (string | undefined)[];
      sessionIds?: readonly (string | undefined)[]
    },
  ): AdmissionScopes {
    const roomIds = uniq([w.roomId, ...(extra?.roomIds ?? [])]);
    const sessionIds = uniq([
      w.owner && w.owner !== "user" ? w.owner : undefined,
      ...w.steps.map((s) => s.assignee.sessionId),
      ...w.attempts.map((a) => a.assignee.sessionId),
      ...(extra?.sessionIds ?? []),
    ]);
    return {
      roomIds,
      sessionIds,
      projectIds: this.projectsFor(roomIds, sessionIds, [w.project?.id, ...(extra?.projectIds ?? [])]),
    };
  }

  scopesForConversation(
    conversationId: string,
    extra?: { recipient?: string; senderId?: string; projectId?: string; includeRoomMembers?: boolean },
  ): AdmissionScopes {
    const conv = this.r.host.bus.conversations.get(conversationId);
    const isDirect = conv?.kind === "direct" || conversationId.startsWith("dm_");
    const isRoom = conv?.kind === "room";
    const directSid = isDirect
      ? (conversationId.startsWith("dm_") ? conversationId.slice(3) : conversationId)
      : undefined;
    const roomIds = isRoom ? [conversationId] : [];
    const roomMembers = isRoom && extra?.includeRoomMembers
      ? [...this.r.host.bus.sessions.values()]
          .filter((s) => !s.archivedAt && s.communicationEnabled && s.provider !== "reader" &&
            Boolean(this.r.host.member(conversationId, s.id)?.historyScope !== "none" &&
              this.r.host.member(conversationId, s.id)))
          .map((s) => s.id)
      : [];
    const sessionIds = uniq([
      directSid, extra?.recipient, extra?.senderId && extra.senderId !== "user" ? extra.senderId : undefined,
      !isRoom && !isDirect ? conversationId : undefined, ...roomMembers,
    ]);
    return { roomIds, sessionIds, projectIds: this.projectsFor([conversationId], sessionIds, [extra?.projectId]) };
  }

  scopesForNative(sessionId: string, projectId?: string): AdmissionScopes {
    const sessionIds = uniq([sessionId]);
    return { roomIds: [], sessionIds, projectIds: this.projectsFor([], sessionIds, [projectId]) };
  }

  effectivePool(root: string): LearningPool {
    return this.allocations.get(root)?.pool ?? preferredPoolForRoot(root);
  }

  private hasLegacyRealReading(root: string): boolean {
    for (const row of this.r.host.store.records<{ workId: string }>("curator.calibration_real").values()) {
      if (row.workId && canonicalWorkRoot(row.workId) === root) return true;
    }
    return false;
  }

  isProtectionExcludedByPool(root: string): boolean {
    const alloc = this.allocations.get(root);
    if (alloc) return alloc.pool !== "protection";
    return (this.hasLegacyRealReading(root) || this.isWorkRoot(root)) && this.effectivePool(root) !== "protection";
  }

  isCalibrationExcludedByPool(workId: string): boolean {
    const root = canonicalWorkRoot(workId);
    return (this.allocations.get(root)?.pool ?? this.effectivePool(root)) !== "real_calibration";
  }

  allocatePoolInTx(
    tx: UnitOfWork,
    root: string,
    requestedPool: LearningPool,
    workId?: string,
  ): { allowed: boolean; pool: LearningPool } {
    const existing = this.allocations.get(root);
    if (existing) return { allowed: existing.pool === requestedPool, pool: existing.pool };
    const assigned = preferredPoolForRoot(root);
    const rec: PoolAllocation = {
      root,
      ...(workId ? { workId } : {}),
      pool: assigned,
      policy: "deterministic_hash_v1",
      assignedAt: new Date().toISOString(),
    };
    this.r.host.store.putRecord(tx, "learning.pool_allocations", root, rec);
    put(tx, this.allocations, root, rec);
    return { allowed: assigned === requestedPool, pool: assigned };
  }

  isSessionScopeRevoked(actor: string, roomId: string, projectId?: string): boolean {
    const s = this.r.host.bus.sessions.get(actor);
    if (!s || s.archivedAt || !s.communicationEnabled || s.provider === "reader") return true;
    if (roomId && !roomId.startsWith("dm_") && roomId !== actor) {
      const m = this.r.host.member(roomId, actor);
      if (!m || m.historyScope === "none") return true;
    }
    return Boolean(projectId && !this.r.context.activeProject(projectId));
  }

  isWorkRevoked(workId: string, opts?: { actor?: string; checkParticipants?: boolean }): boolean {
    const w = this.r.host.store.records<Work>("work").get(workId);
    if (!w || w.control === "cancelled") return true;
    if (w.project?.id) {
      const binding = this.r.context.activeProject(w.project.id)
        ? this.r.context.projectBinding(w.roomId, w.project.id)
        : undefined;
      if (!binding || binding.revision !== w.project.revision) return true;
    }
    const ok = (sid: string) => sid === "user" || !this.isSessionScopeRevoked(sid, w.roomId);
    if (!ok(w.owner) || !workAuthority(this.r.host, w).historical ||
      this.r.host.hasInvalidatedAcceptanceWithoutActive(w.workId, w.revision))
      return true;
    if (opts?.actor && !ok(opts.actor)) return true;
    if (opts?.checkParticipants !== false) {
      for (const att of w.attempts) {
        if (!att.submittedAt && !att.items) continue;
        if (!ok(att.assignee.sessionId) || !this.r.host.current(w.roomId, att.assignee)) return true;
        const step = w.steps.find((s) => s.id === att.stepId);
        const parents = uniq([
          ...(step?.instructionOrigins ?? []),
          ...att.inputs.flatMap((i) => i.resources ?? []),
          ...(att.items ?? []).flatMap((i) => i.resources ?? []),
        ]);
        if (parents.length && !this.r.host.allowedParents(att.assignee.sessionId, parents, w.roomId)) return true;
      }
    }
    if (w.roomRequest) {
      const src = this.r.host.sourceMessage(w.roomRequest.messageId);
      if (!src || src.revision !== w.roomRequest.revision) return true;
    }
    return false;
  }

  private checkPersistedKey(key: string): { ok: boolean; reason: EligibilityReason } {
    const rec = this.eligibility.get(key);
    return rec ? { ok: rec.autoAllowed, reason: rec.reason } : { ok: false, reason: "legacy_unknown" };
  }

  checkWorkPersistedEligibility(
    w: Work,
    opts?: { attemptId?: string; requireAccepted?: boolean; acceptId?: string },
  ): { ok: boolean; reason: EligibilityReason } {
    const c = this.checkPersistedKey(`work_create:${w.workId}`);
    if (!c.ok) return c;
    const denied = this.eligibility.get(`work_denied:${w.workId}`);
    if (denied && !denied.autoAllowed) return { ok: false, reason: denied.reason };
    const atts = opts?.attemptId
      ? w.attempts.filter((a) => a.id === opts.attemptId)
      : w.attempts.filter((a) => a.submittedAt && a.items && !a.pendingResult);
    for (const att of atts) {
      if (!att.submittedAt || !att.items || att.pendingResult) continue;
      const sub = this.checkPersistedKey(`work_submit:${w.workId}:${att.id}`);
      if (!sub.ok) return sub;
    }
    if (opts?.requireAccepted) {
      const hist = this.r.host.acceptanceHistory(w.workId);
      const acc = opts.acceptId
        ? hist.find((a) => a.id === opts.acceptId && a.status === "active")
        : hist.find((a) => a.status === "active");
      if (!acc) return { ok: false, reason: "legacy_unknown" };
      const accRes = this.checkPersistedKey(`work_accept:${w.workId}:${acc.id}`);
      if (!accRes.ok) return accRes;
    }
    if (w.roomRequest) {
      const msgRec = this.eligibility.get(`message:${w.roomRequest.messageId}`);
      if (msgRec && !msgRec.autoAllowed) return { ok: false, reason: msgRec.reason };
    }
    return { ok: true, reason: "eligible" };
  }

  checkMessagePersistedEligibility(id: string) { return this.checkPersistedKey(`message:${id}`); }
  checkNativePersistedEligibility(id: string) { return this.checkPersistedKey(`native:${id}`); }

  checkWorkNotePersistedEligibility(w: Work, workNoteKey: string): { ok: boolean; reason: EligibilityReason } {
    const [, kind, , itemId] = workNoteKey.split(":");
    if (!itemId) return { ok: false, reason: "legacy_unknown" };
    if (kind === "accept")
      return this.checkWorkPersistedEligibility(w, { requireAccepted: true, acceptId: itemId });
    if (kind === "redo") {
      const base = this.checkWorkPersistedEligibility(w);
      return base.ok ? this.checkPersistedKey(`work_redo:${w.workId}:${itemId}`) : base;
    }
    return { ok: false, reason: "legacy_unknown" };
  }

  private findNativeEventRowId(sessionId: string, nativeKeyStr: string, epoch: number): string | undefined {
    const events = this.r.host.bus.nativeEvents;
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]!;
      if (e.sessionId === sessionId && (e.bindingEpoch ?? 1) === epoch && this.nativeKeyOf?.(e) === nativeKeyStr)
        return e.id;
    }
    return undefined;
  }

  checkWork(
    w: Work,
    purpose: LearningPurpose,
    opts: { mode: AdmissionMode; attemptId?: string; actor?: string; requireAccepted?: boolean; checkPool?: boolean },
  ): AdmissionVerdict {
    if (!w.roomId) return deny(opts.mode, purpose, "missing_room_scope");
    if (this.isWorkRevoked(w.workId, { actor: opts.actor })) return deny(opts.mode, purpose, "source_revoked");
    const needsAcc = opts.requireAccepted === true || purpose === "protection" || purpose === "real_calibration";
    let adoptedId: string | undefined;
    if (needsAcc) {
      const adopted = this.r.host.service<WorkService>("work")?.acceptance.adopted(w);
      if (!adopted) return deny(opts.mode, purpose, "acceptance_required", "no_active_acceptance");
      adoptedId = adopted.id;
      if ((purpose === "protection" || purpose === "real_calibration") &&
        w.attempts.some((a) => !!a.redo || a.review?.verdict === "reject")) {
        return deny(opts.mode, purpose, "work_had_rework");
      }
    }
    if (opts.mode === "manual") return allow("manual", purpose);
    const p = this.r.runtime.policy;
    if (p.autoCapture !== true) return deny("auto", purpose, "capture_disabled", "auto_capture_off");
    const capOk = (purpose === "memory_capture" || purpose === "memory_maintenance")
      ? this.r.runtime.enabled("memory")
      : this.r.runtime.enabled("individual") || this.r.runtime.enabled("team");
    if (!capOk) return deny("auto", purpose, "capability_disabled");
    const disabled = matchDisabledScopes(
      p.captureDisabledScopes,
      this.scopesForWork(w, opts.actor ? { sessionIds: [opts.actor] } : undefined),
    );
    if (disabled.length) return deny("auto", purpose, "capture_disabled", disabled.join(","));
    const persisted = this.checkWorkPersistedEligibility(
      w,
      { attemptId: opts.attemptId, requireAccepted: needsAcc, ...(adoptedId ? { acceptId: adoptedId } : {}) },
    );
    if (!persisted.ok) return deny("auto", purpose, "source_not_eligible", persisted.reason);
    if (opts.checkPool !== false && (purpose === "protection" || purpose === "real_calibration")) {
      const pool = this.effectivePool(canonicalWorkRoot(w.workId));
      return pool === purpose ? allow("auto", purpose, pool) : deny("auto", purpose, "pool_mismatch", pool);
    }
    return allow("auto", purpose);
  }

  samplePoolReport(opts?: { calibrationQualified?: boolean }): LearningSampleEvidenceDto {
    const byRoot = new Map<string, Work>();
    for (const w of this.r.host.store.records<Work>("work").values()) {
      if (w.control === "cancelled" || !w.attempts.some((a) => !!a.items?.length && !a.pendingResult)) continue;
      const root = canonicalWorkRoot(w.workId);
      if (!byRoot.has(root)) byRoot.set(root, w);
    }
    let candidateTotal = 0;
    let excludedNoAcceptance = 0;
    let effectiveProtection = 0;
    let effectiveRealAA = 0;
    const excludedByReason: Record<string, number> = {};
    for (const [root, w] of byRoot) {
      candidateTotal++;
      const pool = this.effectivePool(root);
      const verdict = this.checkWork(w, pool, { mode: "auto", requireAccepted: true, checkPool: true });
      if (verdict.allowed) {
        if (pool === "protection") effectiveProtection++;
        else effectiveRealAA++;
      }
      else {
        if (verdict.code === "acceptance_required") excludedNoAcceptance++;
        excludedByReason[verdict.code] = (excludedByReason[verdict.code] ?? 0) + 1;
      }
    }
    const enrolledProtection = this.r.curator.regression.listCases({ protectionOnly: true }).length;
    const realCal = this.r.curator.calibration.realCalibration();
    const realAaBarActive = Boolean(realCal.realAA.barActive);
    const insufficientReasons = [
      ...(!realAaBarActive ? ["real_aa_below_minimum"] : []),
      ...(enrolledProtection === 0 ? ["no_enrolled_protection"] : []),
    ];
    return {
      candidateTotal, excludedNoAcceptance, effectiveProtection, effectiveRealAA, enrolledProtection,
      recordedRealAA: realCal.realAA.n, minRealAA: MIN_AA, realAaBarActive,
      calibrationQualified: opts?.calibrationQualified ?? Boolean(this.r.curator.calibration.report({ includeSampleEvidence: false }).qualified),
      insufficientReasons, excludedByReason, insufficientEvidence: insufficientReasons.length > 0,
    };
  }

  checkConversationSource(
    args: {
      conversationId: string;
      messageId?: string;
      nativeRowId?: string;
      recipient?: string;
      senderId?: string;
      projectId?: string
    },
    purpose: LearningPurpose,
    mode: AdmissionMode,
  ): AdmissionVerdict {
    if (!args.conversationId) return deny(mode, purpose, "missing_source_scope");
    if (args.recipient && this.isSessionScopeRevoked(args.recipient, args.conversationId, args.projectId))
      return deny(mode, purpose, "source_revoked");
    if (mode === "manual") return allow("manual", purpose);
    const p = this.r.runtime.policy;
    if (p.autoCapture !== true) return deny("auto", purpose, "capture_disabled", "auto_capture_off");
    const disabled = matchDisabledScopes(
      p.captureDisabledScopes,
      this.scopesForConversation(args.conversationId, args),
    );
    if (disabled.length) return deny("auto", purpose, "capture_disabled", disabled.join(","));
    if (args.messageId) {
      const res = this.checkMessagePersistedEligibility(args.messageId);
      if (!res.ok) return deny("auto", purpose, "source_not_eligible", res.reason);
    }
    else if (args.nativeRowId) {
      const res = this.checkNativePersistedEligibility(args.nativeRowId);
      if (!res.ok) return deny("auto", purpose, "source_not_eligible", res.reason);
    }
    return allow("auto", purpose);
  }

  checkGrant(grantId: string, purpose: LearningPurpose): AdmissionVerdict {
    const meta = this.r.context.grantMeta(grantId);
    if (!meta || !meta.allowLearning || this.r.context.learningRevoked(grantId)) {
      return deny(meta?.isAuto ? "auto" : "manual", purpose, "source_revoked");
    }
    if (!meta.isAuto) return allow("manual", purpose);
    if (!meta.key || this.isSessionScopeRevoked(meta.recipient, meta.source, meta.projectId))
      return deny("auto", purpose, "source_revoked");
    const p = this.r.runtime.policy;
    if (p.autoCapture !== true) return deny("auto", purpose, "capture_disabled", "auto_capture_off");
    if (meta.key.startsWith("worknote:")) {
      const wid = meta.key.split(":")[2];
      const w = wid ? this.r.host.store.records<Work>("work").get(wid) : undefined;
      if (!w || this.isWorkRevoked(w.workId, { actor: meta.recipient }))
        return deny("auto", purpose, "source_revoked");
      const disabled = matchDisabledScopes(
        p.captureDisabledScopes,
        this.scopesForWork(w, { projectIds: [meta.projectId], sessionIds: [meta.recipient] }),
      );
      if (disabled.length) return deny("auto", purpose, "capture_disabled", disabled.join(","));
      const res = this.checkWorkNotePersistedEligibility(w, meta.key);
      return res.ok ? allow("auto", purpose) : deny("auto", purpose, "source_not_eligible", res.reason);
    }
    const disabled = matchDisabledScopes(
      p.captureDisabledScopes,
      this.scopesForConversation(meta.source, { recipient: meta.recipient, projectId: meta.projectId }),
    );
    if (disabled.length) return deny("auto", purpose, "capture_disabled", disabled.join(","));
    if (this.r.host.bus.conversations.get(meta.source)) {
      const msg = this.r.host.sourceMessage(messageId(meta.key));
      if (!msg) return deny("auto", purpose, "source_revoked");
      const fence = this.r.host.service("memory")?.autoCapture.downgradeFenceSeqForRoom(meta.source) ?? 0;
      if (fence > 0 && msg.seq <= fence) return deny("auto", purpose, "source_revoked", "downgrade_fence");
      const res = this.checkMessagePersistedEligibility(msg.id);
      return res.ok ? allow("auto", purpose) : deny("auto", purpose, "source_not_eligible", res.reason);
    }
    const neId = this.findNativeEventRowId(meta.source, meta.key, meta.epoch);
    if (!neId) return deny("auto", purpose, "source_not_eligible", "legacy_unknown");
    const res = this.checkNativePersistedEligibility(neId);
    return res.ok ? allow("auto", purpose) : deny("auto", purpose, "source_not_eligible", res.reason);
  }

  issueAutoGrantDetailed(
    tx: UnitOfWork,
    input: {
      source: string;
      key: string;
      recipient: string;
      projectId?: string;
      objective?: string;
      purpose: LearningPurpose;
      workId?: string
    },
  ): {
    status: "granted";
    grantId: string
  } | {
    status: "paused";
    code: string
  } | {
    status: "revoked";
    code: string
  } {
    const p = this.r.runtime.policy;
    if (p.autoCapture !== true) return { status: "paused", code: "capture_disabled" };
    if (!input.key) return { status: "revoked", code: "missing_key" };
    if (this.isSessionScopeRevoked(input.recipient, input.source, input.projectId))
      return { status: "revoked", code: "source_revoked" };
    const mapDeny = (v: AdmissionVerdict) => !v.allowed
      ? (v.code === "capture_disabled"
        ? { status: "paused" as const, code: v.code }
        : { status: "revoked" as const, code: v.code })
      : undefined;
    if (input.key.startsWith("worknote:")) {
      const w = input.key.split(":")[2]
        ? this.r.host.store.records<Work>("work").get(input.key.split(":")[2]!)
        : undefined;
      if (!w || this.isWorkRevoked(w.workId, { actor: input.recipient }))
        return { status: "revoked", code: "work_revoked" };
      if (matchDisabledScopes(
        p.captureDisabledScopes,
        this.scopesForWork(w, { projectIds: [input.projectId], sessionIds: [input.recipient] }),
      ).length) {
        return { status: "paused", code: "capture_disabled" };
      }
      if (!this.checkWorkNotePersistedEligibility(w, input.key).ok)
        return { status: "revoked", code: "worknote_ineligible" };
    }
    else {
      if (input.workId) {
        const w = this.r.host.store.records<Work>("work").get(input.workId);
        if (!w) return { status: "revoked", code: "work_unavailable" };
        const d = mapDeny(this.checkWork(w, input.purpose, {
          mode: "auto",
          actor: input.recipient,
          checkPool: false,
        }));
        if (d) return d;
      }
      if (this.r.host.bus.conversations.get(input.source)) {
        const msg = this.r.host.sourceMessage(messageId(input.key));
        if (!msg) return { status: "revoked", code: "message_unavailable" };
        const fence = this.r.host.service("memory")?.autoCapture.downgradeFenceSeqForRoom(input.source) ?? 0;
        if (fence > 0 && msg.seq <= fence) return { status: "revoked", code: "downgrade_fenced" };
        const d = mapDeny(this.checkConversationSource(
          { conversationId: input.source, messageId: msg.id, recipient: input.recipient, projectId: input.projectId },
          input.purpose,
          "auto",
        ));
        if (d) return d;
      }
      else {
        const neId = this.findNativeEventRowId(
          input.source,
          input.key,
          this.r.host.bus.sessions.get(input.source)?.bindingEpoch ?? 1,
        );
        if (!neId) return { status: "revoked", code: "native_event_unavailable" };
        const d = mapDeny(this.checkConversationSource(
          { conversationId: input.source, nativeRowId: neId, recipient: input.recipient, projectId: input.projectId },
          input.purpose,
          "auto",
        ));
        if (d) return d;
      }
    }
    const grantId = this.r.context.issueAutoLearningGrant(tx, input);
    return grantId ? { status: "granted", grantId } : { status: "revoked", code: "grant_denied" };
  }

  issueAutoGrant(
    tx: UnitOfWork,
    input: {
      source: string;
      key: string;
      recipient: string;
      projectId?: string;
      objective?: string;
      purpose: LearningPurpose;
      workId?: string
    },
  ): string | undefined {
    const res = this.issueAutoGrantDetailed(tx, input);
    return res.status === "granted" ? res.grantId : undefined;
  }

  checkMaintenance(versionIds: readonly string[], isAuto: boolean): AdmissionVerdict {
    const p = this.r.runtime.policy;
    const mode: AdmissionMode = isAuto ? "auto" : "manual";
    if (isAuto) {
      if (p.autoCapture !== true)
        return deny("auto", "memory_maintenance", "capture_disabled", "auto_capture_off");
      if (!this.r.runtime.enabled("memory")) return deny("auto", "memory_maintenance", "capability_disabled");
    }
    for (const vid of versionIds) {
      const v = this.r.version(vid);
      if (!v || v.redacted ||
        (!v.claims?.length && !v.independentSupport && v.grants.some((g) => this.r.context.learningRevoked(g)))) {
        return deny(mode, "memory_maintenance", "source_revoked");
      }
      const liveGrants = this.r.liveGrants(v);
      if (!liveGrants.length) return deny(mode, "memory_maintenance", "source_revoked");
      for (const gid of liveGrants) {
        const meta = this.r.context.grantMeta(gid);
        if (!meta || !meta.allowLearning || this.r.context.learningRevoked(gid) ||
          (meta.isAuto && this.isSessionScopeRevoked(meta.recipient, meta.source, meta.projectId))) {
          return deny(mode, "memory_maintenance", "source_revoked");
        }
      }
      if (!isAuto) continue;
      const disabled = matchDisabledScopes(p.captureDisabledScopes, this.scopesForVersion(v));
      if (disabled.length) return deny("auto", "memory_maintenance", "capture_disabled", disabled.join(","));
      for (const gid of liveGrants) {
        const meta = this.r.context.grantMeta(gid);
        if (!meta) return deny("auto", "memory_maintenance", "source_revoked");
        if (meta.isAuto) {
          const gv = this.checkGrant(gid, "memory_maintenance");
          if (!gv.allowed) return gv;
        }
        else {
          const gDis = matchDisabledScopes(
            p.captureDisabledScopes,
            this.scopesForConversation(meta.source, { recipient: meta.recipient, projectId: meta.projectId }),
          );
          if (gDis.length) return deny("auto", "memory_maintenance", "capture_disabled", gDis.join(","));
        }
      }
    }
    return allow(mode, "memory_maintenance");
  }

  checkReflection(versionId: string, isAuto: boolean): AdmissionVerdict {
    const mode: AdmissionMode = isAuto ? "auto" : "manual";
    const v = this.r.version(versionId);
    if (!v || v.redacted || !this.r.usable(v) ||
      (v.scope.kind === "project" && v.scope.id && !this.r.context.activeProject(v.scope.id))) {
      return deny(mode, "research", "source_revoked");
    }
    if (!isAuto) return allow("manual", "research");
    const p = this.r.runtime.policy;
    if (p.autoCapture !== true) return deny("auto", "research", "capture_disabled", "auto_capture_off");
    const disabled = matchDisabledScopes(p.captureDisabledScopes, this.scopesForVersion(v));
    if (disabled.length) return deny("auto", "research", "capture_disabled", disabled.join(","));
    if (v.study) {
      const studyJob = this.r.runtime.byKey(v.study);
      if (studyJob?.model) {
        const sv = this.checkRequest(studyJob.model);
        if (!sv.allowed) return sv;
      }
    }
    return allow("auto", "research");
  }

  private checkTidyLedger(req: Pick<Request, "role" | "mode" | "refs" | "key">): AdmissionVerdict {
    const p = this.r.runtime.policy;
    if (p.autoCapture !== true) return deny("auto", "research", "capture_disabled", "auto_capture_off");
    if (!this.r.runtime.enabled(req.mode)) return deny("auto", "research", "capability_disabled");
    const mechIds = req.refs.slice(3);
    const matched = mechIds.length >= 2
      ? this.r.curator.research.ledger.listMechanisms().filter((m) => mechIds.includes(m.id))
      : [];
    if (matched.length < 2) return deny("auto", "research", "source_revoked");
    for (const m of matched) {
      const roomIds = uniq([m.scopeKind === "room" ? m.scopeId : undefined]);
      const sessionIds = uniq([
        m.layer === "team" ? undefined : m.actor,
        ...(m.memberIds ?? []),
        m.reviewer,
        m.scopeKind === "session" ? m.scopeId : undefined,
      ]);
      const projectIds = this.projectsFor(roomIds, sessionIds, [m.scopeKind === "project" ? m.scopeId : undefined]);
      if (sessionIds.some((sid) => this.isSessionScopeRevoked(sid, roomIds[0] ?? sid, projectIds[0])))
        return deny("auto", "research", "source_revoked");
      const disabled = matchDisabledScopes(p.captureDisabledScopes, { roomIds, projectIds, sessionIds });
      if (disabled.length) return deny("auto", "research", "capture_disabled", disabled.join(","));
      for (const ak of m.assessmentKeys) {
        const rd = this.r.curator.research.getReading(ak);
        if (!rd) {
          if (this.r.curator.research.isAssessmentRevoked(ak)) return deny("auto", "research", "source_revoked");
          continue;
        }
        const av = this.checkRequest({ role: "learning_evaluator", mode: req.mode, refs: rd.refs, key: ak });
        if (!av.allowed) return av;
      }
    }
    return allow("auto", "research");
  }

  private checkReplaySetSlots(setId: string, purpose: LearningPurpose, checkAutoPolicy: boolean): AdmissionVerdict {
    const sets = this.r.curator.replay.sets;
    const frozen = sets.find(setId);
    if (!frozen) return deny(checkAutoPolicy ? "auto" : "manual", purpose, "replay_set_required");
    const p = this.r.runtime.policy;
    for (const slot of frozen.cases) {
      if (sets.slotRevoked(slot))
        return deny(slot.grant.startsWith("auto:") ? "auto" : "manual", purpose, "source_revoked");
      if (!checkAutoPolicy || !slot.grant.startsWith("auto:")) continue;
      if (p.autoCapture !== true) return deny("auto", purpose, "capture_disabled", "auto_capture_off");
      const disabled = matchDisabledScopes(
        p.captureDisabledScopes,
        this.scopesForConversation(slot.room, { recipient: slot.actor, projectId: slot.project }),
      );
      if (disabled.length) return deny("auto", purpose, "capture_disabled", disabled.join(","));
      const originBody = slot.origin.slice("auto:".length);
      const checkOriginWork = (wid: string | undefined) => {
        const w = wid ? this.r.host.store.records<Work>("work").get(wid) : undefined;
        if (!w) return deny("auto", purpose, "source_revoked");
        const wv = this.checkWork(
          w,
          slot.partition === "protection" ? "protection" : "research",
          { mode: "auto", actor: slot.actor, checkPool: slot.partition === "protection" },
        );
        return wv.allowed ? undefined : { ...wv, purpose };
      };
      if (originBody.startsWith("work:") || originBody.startsWith("teamprot:")) {
        const err = checkOriginWork(originBody.split(":")[1]);
        if (err) return err;
      }
      else if (originBody.startsWith("prot:") || originBody.startsWith("reguns:") ||
        originBody.startsWith("shared-prot:")) {
        const cid = originBody.split(":")[1];
        const rc = cid
          ? this.r.host.store.records<{ sourceWorkId?: string }>("curator.regression_cases").get(cid)
          : undefined;
        if (!rc) return deny("auto", purpose, "source_revoked");
        if (rc.sourceWorkId) {
          const err = checkOriginWork(rc.sourceWorkId);
          if (err) return err;
        }
      }
      else if (originBody.startsWith("held:") || originBody.startsWith("shared-src:") ||
        originBody.startsWith("conv:")) {
        const ak = slot.sourceAssessKey ?? (originBody.startsWith("held:")
          ? originBody.slice("held:".length)
          : undefined);
        if (ak) {
          const rd = this.r.curator.research.getReading(ak);
          if (!rd) return deny("auto", purpose, "source_revoked");
          const av = this.checkRequest({ role: "learning_evaluator", mode: "individual", refs: rd.refs, key: ak });
          if (!av.allowed) return { ...av, purpose };
        }
      }
    }
    return allow(checkAutoPolicy ? "auto" : "manual", purpose);
  }

  hasAutoGrant(grants: readonly string[]): boolean {
    return grants.some((g) => this.r.context.isAutoGrant(g));
  }

  checkRequest(req: Pick<Request, "role" | "mode" | "refs" | "key">): AdmissionVerdict {
    const head = req.refs[0] ?? "";
    if (head.startsWith("calibration/")) return allow("auto", "real_calibration");
    if (head === "calibration_real/v1") {
      const kind = req.refs[1];
      const wid = kind === "real_aa" || kind === "real_aa_exec" || kind === "same_draft_aa"
        ? req.refs[2]
        : kind === "planted" ? req.refs[2]?.split("/")[0] : undefined;
      const w = wid ? this.r.host.store.records<Work>("work").get(wid) : undefined;
      return w
        ? this.checkWork(w, "real_calibration", { mode: "auto", requireAccepted: true, checkPool: true })
        : deny("auto", "real_calibration", "source_revoked");
    }
    if (head === "feedback/v1") {
      const [, conversationId, msgOrNat, actor, workId, attemptId] = req.refs;
      if (!conversationId || !msgOrNat || !actor) return deny("auto", "feedback", "source_revoked");
      if (workId) {
        const w = this.r.host.store.records<Work>("work").get(workId);
        if (!w) return deny("auto", "feedback", "source_revoked");
        const wv = this.checkWork(
          w,
          "feedback",
          { mode: "auto", attemptId: attemptId || undefined, actor, checkPool: false },
        );
        if (!wv.allowed) return wv;
      }
      if (msgOrNat.startsWith("native:")) {
        const neId = msgOrNat.slice("native:".length);
        const epoch = this.r.host.bus.sessions.get(actor)?.bindingEpoch ?? 1;
        const ne = [...this.r.host.bus.nativeEvents].reverse().find((e) => e.sessionId === actor &&
          e.nativeEventId === neId &&
          (e.bindingEpoch ?? 1) === epoch);
        return this.checkConversationSource(
          { conversationId, nativeRowId: ne?.id ?? "missing", recipient: actor },
          "feedback",
          "auto",
        );
      }
      return this.checkConversationSource(
        { conversationId, messageId: msgOrNat, recipient: actor },
        "feedback",
        "auto",
      );
    }
    if (req.role === "memory_backfill") {
      const isAuto = this.hasAutoGrant(req.refs);
      for (const gid of req.refs) {
        const gv = this.checkGrant(gid, "memory_capture");
        if (!gv.allowed) return gv;
      }
      return allow(isAuto ? "auto" : "manual", "memory_capture");
    }
    if (req.role === "memory_maintenance")
      return this.checkMaintenance(req.refs, this.isAutoMaintenanceKey(req.key));
    if (head === "assess_conv" || head === "assess" || head.startsWith("{")) {
      const grants = req.refs.slice(4);
      const isAuto = this.hasAutoGrant(grants);
      const mode: AdmissionMode = isAuto ? "auto" : "manual";
      const purpose: LearningPurpose = req.refs[1] === "sample" ? "sample" : "research";
      if (head !== "assess_conv" && req.refs[2]) {
        const w = this.r.host.store.records<Work>("work").get(req.refs[2]);
        if (!w) return deny(mode, purpose, "source_revoked");
        const wv = this.checkWork(w, purpose, { mode, attemptId: req.refs[3], checkPool: false });
        if (!wv.allowed) return wv;
      }
      for (const gid of grants) {
        const gv = this.checkGrant(gid, purpose);
        if (!gv.allowed) return gv;
      }
      return allow(mode, purpose);
    }
    if (head === "tidy_ledger/v1") return this.checkTidyLedger(req);
    if (req.role === "adoption_reflection" || head === "reflection/v1" || head === "reflect") {
      return req.refs[1]
        ? this.checkReflection(req.refs[1], this.isAutoReflectionKey(req.key))
        : deny("auto", "research", "source_revoked");
    }
    if (head === "try/v1") {
      const [, vid, gid] = req.refs;
      const v = vid ? this.r.version(vid) : undefined;
      return v && !v.redacted && gid ? this.checkGrant(gid, "replay") : deny("manual", "replay", "source_revoked");
    }
    if (req.role === "blind_draft" || req.role === "verify") {
      return req.refs.length === 1 && req.refs[0]
        ? this.checkGrant(req.refs[0], "research")
        : deny("manual", "research", "source_revoked");
    }
    if (req.role === "learning_study" || head.startsWith("study") || head.startsWith("consolidate")) {
      const isCons = head.startsWith("consolidate");
      const rawIds = req.refs.slice(3);
      if (!rawIds.length) return deny("manual", "research", "source_revoked");
      const assessKeys: string[] = [];
      for (const rid of rawIds) {
        if (!isCons) {
          assessKeys.push(rid);
          continue;
        }
        const row = this.r.curator.research.shared.rows.get(rid);
        if (!row?.assessment || row.grants.some((g) => this.r.context.learningRevoked(g)))
          return deny("auto", "research", "source_revoked");
        assessKeys.push(row.assessment);
      }
      if (isCons) {
        const base = req.refs[1] ? this.r.version(req.refs[1]) : undefined;
        if (!base || base.redacted || !this.r.usable(base)) return deny("auto", "research", "source_revoked");
      }
      let anyAuto = false;
      for (const ak of assessKeys) {
        const rd = this.r.curator.research.getReading(ak);
        if (!rd) return deny("auto", "research", "source_revoked");
        if (this.hasAutoGrant(rd.refs.slice(4))) anyAuto = true;
        const v = this.checkRequest({ role: "learning_evaluator", mode: req.mode, refs: rd.refs, key: ak });
        if (!v.allowed) return v;
      }
      if (req.refs[2]) {
        const hasAutoSlot = Boolean(this.r.curator.replay.sets.find(req.refs[2])?.cases.some((s) => s.grant.startsWith("auto:")));
        if (hasAutoSlot) anyAuto = true;
        const sv = this.checkReplaySetSlots(req.refs[2], "research", anyAuto || hasAutoSlot);
        if (!sv.allowed) return sv;
      }
      return allow(anyAuto ? "auto" : "manual", "research");
    }
    if ((head === "review" || head === "probe/v1") && req.refs[1]) {
      const job = this.r.runtime.byKey(req.refs[1]);
      return job?.model ? this.checkRequest(job.model) : deny("auto", "research", "source_revoked");
    }
    if (head === "rerun/v1" && req.refs[2]) {
      const rd = this.r.curator.research.getReading(req.refs[2]);
      return rd
        ? this.checkRequest({ role: "learning_evaluator", mode: req.mode, refs: rd.refs, key: req.refs[2] })
        : deny("auto", "research", "source_revoked");
    }
    if (head === "replay/v1") {
      const ticketId = req.refs[1];
      const ticket = ticketId ? this.r.curator.replay.ticketInfo(ticketId) : undefined;
      const v = ticket ? this.r.version(ticket.version) : undefined;
      if (!ticketId || !ticket || !v || v.redacted) return deny("auto", "replay", "source_revoked");
      if (!this.r.curator.replay.isTicketEnvironmentEquivalent(ticketId))
        return deny("auto", "replay", "replay_environment_changed");
      let isAuto = false;
      if (v.study) {
        const job = this.r.runtime.byKey(v.study);
        if (!job?.model) return deny("auto", "replay", "source_revoked");
        isAuto = this.isAutoRequest(job.model);
        const sv = this.checkRequest(job.model);
        if (!sv.allowed) return { ...sv, purpose: "replay" };
      }
      for (const sid of [ticket.set, ...ticket.protections]) {
        const set = this.r.curator.replay.sets.find(sid);
        if (!set) return deny(isAuto ? "auto" : "manual", "replay", "replay_set_required");
        const hasAutoSlot = set.cases.some((s) => s.grant.startsWith("auto:"));
        if (hasAutoSlot) isAuto = true;
        const sv = this.checkReplaySetSlots(sid, "replay", isAuto || hasAutoSlot);
        if (!sv.allowed) return sv;
      }
      return allow(isAuto ? "auto" : "manual", "replay");
    }
    return deny("auto", "research", "unknown_learning_request");
  }

  isAutoRequest(req: Pick<Request, "role" | "mode" | "refs" | "key">): boolean {
    const head = req.refs[0] ?? "";
    if (head === "calibration_real/v1" || head === "feedback/v1" || head === "tidy_ledger/v1") return true;
    if (req.role === "adoption_reflection" || head === "reflection/v1") return this.isAutoReflectionKey(req.key);
    if (req.role === "memory_backfill") return this.hasAutoGrant(req.refs);
    if (req.role === "memory_maintenance") return this.isAutoMaintenanceKey(req.key);
    if (head === "assess_conv" || head === "assess" || head.startsWith("{"))
      return this.hasAutoGrant(req.refs.slice(4));
    if (req.role === "learning_study" || head.startsWith("study") || head.startsWith("consolidate")) {
      const assessKeys = req.refs.slice(3).map((id) => head.startsWith("consolidate")
        ? this.r.curator.research.shared.rows.get(id)?.assessment ?? ""
        : id);
      if (assessKeys.some((ak) => {
        const rd = ak ? this.r.curator.research.getReading(ak) : undefined;
        return Boolean(rd && this.hasAutoGrant(rd.refs.slice(4)));
      }))
        return true;
      return Boolean(req.refs[2] &&
        this.r.curator.replay.sets.find(req.refs[2])?.cases.some((s) => s.grant.startsWith("auto:")));
    }
    if ((head === "review" || head === "probe/v1") && req.refs[1]) {
      const job = this.r.runtime.byKey(req.refs[1]);
      return Boolean(job?.model && this.isAutoRequest(job.model));
    }
    if (head === "rerun/v1" && req.refs[2]) {
      const rd = this.r.curator.research.getReading(req.refs[2]);
      return Boolean(rd && this.hasAutoGrant(rd.refs.slice(4)));
    }
    if (head === "replay/v1" && req.refs[1]) {
      const ticket = this.r.curator.replay.ticketInfo(req.refs[1]);
      const v = ticket ? this.r.version(ticket.version) : this.r.version(req.refs[1]);
      const studyJob = v?.study ? this.r.runtime.byKey(v.study) : undefined;
      if (studyJob?.model && this.isAutoRequest(studyJob.model)) return true;
      return Boolean(ticket &&
        [
          ticket.set,
          ...ticket.protections,
        ].some((sid) => this.r.curator.replay.sets.find(sid)?.cases.some((s) => s.grant.startsWith("auto:"))));
    }
    return (req.role === "blind_draft" || req.role === "verify") &&
      Boolean(req.refs[0] && this.r.context.isAutoGrant(req.refs[0]));
  }

  assertRequestAllowed(req: Pick<Request, "role" | "mode" | "refs" | "key">) {
    const verdict = this.checkRequest(req);
    requireThat(verdict.allowed, verdict.allowed ? "ok" : verdict.code, 403);
  }

  policySliceForRequest(req: Pick<Request, "role" | "mode" | "refs" | "key">) {
    if (!this.isAutoRequest(req)) return { auto: false };
    const verdict = this.checkRequest(req);
    return { auto: true, allowed: verdict.allowed, code: verdict.allowed ? "ok" : verdict.code };
  }

  cancelReasonForPolicyChange(job: Job): string | undefined {
    if (!job.model) return undefined;
    const verdict = this.checkRequest(job.model);
    if (verdict.allowed) return undefined;
    return verdict.code === "capture_disabled" || verdict.code === "source_not_eligible" ||
      verdict.code === "pool_mismatch"
      ? "capture_disabled"
      : "authorization_changed";
  }

  register(nativeKeyFn: (ev: NativeEvent) => string) {
    this.nativeKeyOf = nativeKeyFn;
    const offBus = this.r.host.bus.onEvent((event) => {
      if (this.closed || this.r.host.store.isClosed) return;
      if (event.eventType === "MessageAccepted" && event.conversationId && event.entityId) {
        const key = `message:${event.entityId}`;
        if (this.eligibility.has(key)) return;
        const m = this.r.host.sourceMessage(event.entityId);
        this.saveEligibility({
          key, sourceKind: "message", entityId: event.entityId,
          ...this.evaluateAutoPolicyNow(this.scopesForConversation(
            event.conversationId,
            { senderId: m?.senderId, includeRoomMembers: true },
          )),
          observedAt: new Date().toISOString(),
        });
        return;
      }
      if (RECHECK_EVENTS.has(event.eventType) ||
        (event.eventType === "ModuleChanged" &&
          (event.payload?.module === "context" ||
            (event.payload?.module === "learning" && event.entityId === "workspace")))) {
        this.r.runtime.recheckInFlight();
        return;
      }
      if (event.eventType === "NativeEventObserved" && event.entityId) {
        const key = `native:${event.entityId}`;
        if (this.eligibility.has(key)) return;
        const ne = [...this.r.host.bus.nativeEvents].reverse().find((e) => e.id === event.entityId);
        if (!ne) return;
        this.saveEligibility({
          key,
          sourceKind: "native",
          entityId: ne.id,
          ...this.evaluateAutoPolicyNow(this.scopesForNative(ne.sessionId)),
          observedAt: new Date().toISOString(),
        });
        return;
      }
      if (event.eventType === "ModuleChanged" && event.payload?.module === "work" && event.entityId) {
        const w = this.r.host.store.records<Work>("work").get(event.entityId);
        if (!w) return;
        const evalRes = this.evaluateAutoPolicyNow(this.scopesForWork(w));
        const nowIso = new Date().toISOString();
        if (!this.eligibility.has(`work_create:${w.workId}`) && w.log.length === 1) {
          this.saveEligibility({
            key: `work_create:${w.workId}`,
            sourceKind: "work_create",
            entityId: w.workId,
            ...evalRes,
            observedAt: nowIso,
          });
        }
        const latestAction = w.log.at(-1)?.action;
        if (!evalRes.autoAllowed && latestAction && LIFECYCLE_ACTIONS.has(latestAction) &&
          !this.eligibility.has(`work_denied:${w.workId}`)) {
          this.saveEligibility({
            key: `work_denied:${w.workId}`,
            sourceKind: "work_lifecycle",
            entityId: w.workId,
            ...evalRes,
            observedAt: nowIso,
          });
        }
        this.rootToWorkId.set(canonicalWorkRoot(w.workId), w.workId);
        if (w.control === "cancelled") this.r.runtime.recheckInFlight();
        for (const att of w.attempts) {
          if (att.submittedAt && att.items && !att.pendingResult &&
            !this.eligibility.has(`work_submit:${w.workId}:${att.id}`)) {
            this.saveEligibility({
              key: `work_submit:${w.workId}:${att.id}`,
              sourceKind: "work_submit",
              entityId: `${w.workId}:${att.id}`,
              ...evalRes,
              observedAt: nowIso,
            });
          }
          if (att.redo && !this.eligibility.has(`work_redo:${w.workId}:${att.id}`)) {
            this.saveEligibility({
              key: `work_redo:${w.workId}:${att.id}`,
              sourceKind: "work_redo",
              entityId: `${w.workId}:${att.id}`,
              ...evalRes,
              observedAt: nowIso,
            });
          }
        }
        for (const acc of this.r.host.acceptanceHistory(w.workId)) {
          if (!this.eligibility.has(`work_accept:${w.workId}:${acc.id}`)) {
            this.saveEligibility({
              key: `work_accept:${w.workId}:${acc.id}`,
              sourceKind: "work_accept",
              entityId: `${w.workId}:${acc.id}`,
              ...evalRes,
              observedAt: nowIso,
            });
          }
        }
      }
    });
    return () => {
      this.closed = true;
      offBus();
    };
  }
}
