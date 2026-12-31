import type {
  HandoffBrief,
  HandoffConstraint,
  HandoffDeliveryEntry,
  HandoffObjection,
  HandoffOpenArgs,
  HandoffOriginalIndexEntry,
  HandoffRoomReference,
  HandoffStepStatus,
  Message,
} from "@keelbay/core";
import { z } from "zod";
import { fingerprint } from "./catalog.js";
import { messageKey } from "./history-contract.js";
import { id, requireThat, type Host } from "./host.js";
import type { Context } from "./context.js";
import { buildSummaryTaint, evaluateSummaryTaint, isSummaryTainted, userWords } from "./compaction.js";
import type { Registry } from "./learning/registry.js";
import { active, type Attempt, type Evidence, type Work } from "./model.js";
import { hashOf, originalSize, type Publications } from "./publications.js";
import { rankVisible, type SearchDocument } from "./retrieval.js";
import type { WorkAccess } from "./work-access.js";
import type { WorkAcceptance } from "./work-acceptance.js";
import type { WorkViews } from "./work-views.js";

export type {
  HandoffBrief,
  HandoffConstraint,
  HandoffDeliveryEntry,
  HandoffObjection,
  HandoffOpenArgs,
  HandoffOriginalIndexEntry,
  HandoffRoomReference,
  HandoffStepStatus,
};

export const handoffBriefSchema = z.strictObject({
  projectId: id.optional(),
  roomId: id.optional(),
  workId: id.optional(),
});

function preferredOpenFormat(item: Evidence): "text" | "base64" {
  if (!item.file) return "text";
  const mime = (item.file.mime ?? "").toLowerCase();
  if (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/javascript"
  ) {
    return "text";
  }
  return "base64";
}

export function workOpenArgs(workId: string, attemptId: string, item: Evidence) {
  return {
    workId,
    attemptId,
    ref: item.ref,
    format: preferredOpenFormat(item),
  };
}

export function messagePlainText(m: Message): string {
  return m.parts
    .map((p) => (p.kind === "text" || p.kind === "markdown" ? p.text : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
}

/** Single authoritative count of open vs owner-overruled review objections (shared across HandoffBrief and AsideService, contract-check). */
export function openReviewCounts(a: Attempt | undefined): {
  openChangeRequests: number;
  overruledChangeRequests: number;
  hasReviewGap: boolean;
} {
  const totalCRs = a?.changeRequests?.length ?? 0;
  const overruled = Boolean(a?.review?.overrideChanges && totalCRs > 0);
  return {
    openChangeRequests: overruled ? 0 : totalCRs,
    overruledChangeRequests: overruled ? totalCRs : 0,
    hasReviewGap: Boolean(a?.reviewGap),
  };
}

/**
 * Shared withdrawn-memory message filter used across `HandoffBriefService` and `AsideService` (`v1.1.1-check`).
 * Checks:
 *  1) withdrawn/retracted parent memory refs (`learning.parent(p)` / `learning.version(p)`) for ALL callers including `"user"`;
 *  2) message origin fingerprint in `memory.ledger` (unless still supported by an actor-readable active memory in scope);
 *  3) full-body AND per-line `ledger.classify` matches across room, matching project, workspace, and caller session scopes.
 */
export function createWithdrawnMessageFilter(
  host: Host,
  actor: string,
  roomIds: ReadonlySet<string>,
  projectIds?: ReadonlySet<string>,
) {
  const learning = host.service<Registry>("learning");
  const ledgerEntries = learning ? learning.ledger.list() : [];
  const blockedMemoryOrigins = new Set<string>();
  for (const entry of ledgerEntries) {
    for (const origin of entry.origins) blockedMemoryOrigins.add(origin);
  }
  const activeMemoryOrigins = new Set<string>();
  const resolvedProjectIds = new Set<string>(projectIds ?? []);
  const ctx = host.service<Context>("context");
  if (ctx) {
    for (const p of host.store.records<{ id: string; archived?: boolean; sources: string[] }>("projects").values()) {
      if (p.sources.some((src) => roomIds.has(src))) resolvedProjectIds.add(p.id);
    }
  }
  if (learning && blockedMemoryOrigins.size > 0) {
    for (const activeMem of learning.activeMemories()) {
      const inScope =
        activeMem.scope.kind === "workspace" ||
        (activeMem.scope.kind === "room" && Boolean(activeMem.scope.id) && roomIds.has(activeMem.scope.id!)) ||
        (activeMem.scope.kind === "project" && Boolean(activeMem.scope.id) && resolvedProjectIds.has(activeMem.scope.id!)) ||
        (activeMem.scope.kind === "session" && activeMem.scope.id === actor &&
          (actor === "user" || roomIds.size === 0 || [...roomIds].some((rid) => {
            const member = host.member(rid, actor);
            return Boolean(member && member.historyScope !== "none");
          })));
      if (!inScope) continue;
      if (actor !== "user") {
        const readScope = {
          ...(activeMem.scope.kind === "room" && activeMem.scope.id ? { roomId: activeMem.scope.id } : {}),
          ...(activeMem.scope.kind === "project" && activeMem.scope.id ? { projectId: activeMem.scope.id } : {}),
        };
        if (!learning.canRead(activeMem, actor, readScope)) continue;
        if (!learning.recall.userCardAllowed(activeMem, { actor, ...readScope, query: "" })) continue;
      }
      for (const origin of activeMem.support) activeMemoryOrigins.add(origin);
    }
  }

    const scopesForRoom = (rid: string): Array<{ kind: "room" | "project" | "workspace" | "session"; id?: string }> => {
    const out: Array<{ kind: "room" | "project" | "workspace" | "session"; id?: string }> = [
      { kind: "room", id: rid },
      { kind: "workspace" },
    ];
    for (const pid of resolvedProjectIds) out.push({ kind: "project", id: pid });
    if (actor !== "user" && [...roomIds].some((rid) => {
      const member = host.member(rid, actor);
      return Boolean(member && member.historyScope !== "none");
    })) out.push({ kind: "session", id: actor });
    return out;
  };

  return {
    isWithdrawn(msg: Message, body: string, msgParents: readonly string[]): boolean {
      if (!learning) return false;
      for (const p of msgParents) {
        const pv = learning.parent(p) ?? learning.version(p);
        if (!pv || pv.mode !== "memory") continue;
        const st = learning.status(pv);
        if (pv.redacted || st === "withdrawn" || st === "rejected" || st === "disputed") {
          return true;
        }
      }
      if (!ledgerEntries.length) return false;
      const rid = msg.conversationId;
      const roomSourceBinding = fingerprint(["room", rid]);
      const msgOrigin = fingerprint([rid, roomSourceBinding, messageKey(msg)]);
      if (blockedMemoryOrigins.has(msgOrigin) && !activeMemoryOrigins.has(msgOrigin)) return true;
      const segments = [
        body,
        ...body
          .split(/\r\n|[\n\r\u2028\u2029]/u)
          .map((l) => l.trim())
          .filter(Boolean),
        ...body
          .split(/(?<!\d)[.!?。！？；;，,:：](?!\d)/u)
          .map((part) => part.trim())
          .filter((part) => part.length >= 2),
      ];
      const uniqueSegments = [...new Set(segments)];
      const scopes = scopesForRoom(rid);
      const historicalSessionIds = new Set<string>();
      const senderSession = host.bus.participants.get(msg.senderId)?.sessionId;
      if (senderSession) historicalSessionIds.add(senderSession);
      for (const membership of host.bus.memberships) {
        if (membership.conversationId !== rid) continue;
        const sessionId = host.bus.participants.get(membership.participantId)?.sessionId;
        if (sessionId) historicalSessionIds.add(sessionId);
      }
      for (const session of host.bus.sessions.values()) historicalSessionIds.add(session.id);
      for (const sessionId of historicalSessionIds) scopes.push({ kind: "session", id: sessionId });
      for (const scope of scopes) {
        for (const seg of uniqueSegments) {
          const candidate = { origins: [msgOrigin], text: seg, topic: "", scope };
          const revival = learning.ledger.classify(candidate);
          if (revival.status === "match" || learning.ledger.containsWithdrawnDirective(candidate)) return true;
        }
      }
      return false;
    },
  };
}

export class HandoffBriefService {
  constructor(
    private readonly host: Host,
    private readonly works: Map<string, Work>,
    private readonly access: WorkAccess,
    private readonly views: WorkViews,
    private readonly publications: Publications,
    private readonly acceptance: WorkAcceptance,
  ) {}

  build(actor: string, input: z.output<typeof handoffBriefSchema>): HandoffBrief {
    return this.host.withinRead(() => {
      requireThat(Boolean(input.projectId || input.roomId || input.workId), "scope_required", 422);
      const observedAt = new Date().toISOString();
      const policyEpoch = this.host.store.provenance.epoch;
      const context = this.host.service<Context>("context");

      // Resolve scoped rooms & works strictly through caller's live read authority.
      const roomIds = new Set<string>();
      if (input.projectId) {
        const proj = context?.activeProject(input.projectId);
        requireThat(proj, "unavailable", 404);
        for (const src of proj.sources) {
          if (actor === "user" || this.host.member(src, actor)) roomIds.add(src);
        }
      }
      if (input.roomId) {
        const conv = this.host.bus.conversations.get(input.roomId);
        requireThat(conv, "unavailable", 404);
        if (actor !== "user") {
          requireThat(
            Boolean(this.host.member(input.roomId, actor)) ||
              Boolean(context?.scopes(actor, { roomId: input.roomId }).some((s) => s.source === input.roomId)),
            "purpose_denied",
            403,
          );
        }
        roomIds.add(input.roomId);
      }

      const targetWorks: Work[] = [];
      if (input.workId) {
        const w = this.works.get(input.workId);
        requireThat(w && this.access.canReadWork(actor, w), "unavailable", 404);
        if (input.roomId) requireThat(w.roomId === input.roomId, "room_mismatch", 422);
        targetWorks.push(w);
        roomIds.add(w.roomId);
      } else {
        for (const w of this.works.values()) {
          if (input.projectId && w.project?.id !== input.projectId) continue;
          if (input.roomId && w.roomId !== input.roomId) continue;
          if (!roomIds.has(w.roomId)) continue;
          if (!this.access.canReadWork(actor, w)) continue;
          targetWorks.push(w);
        }
        targetWorks.sort((a, b) => b.revision - a.revision || a.workId.localeCompare(b.workId));
        // supply-check: Bound multi-work briefs deterministically so room/project briefs stay compact.
        if (targetWorks.length > 8) targetWorks.length = 8;
      }

      // 1. Objectives & STRICTLY AUTHORITATIVE bound user constraints (`contract-check`).
      //    Never dump arbitrary unbound room chatter into `userConstraints`!
      const objectives: HandoffBrief["objectives"] = [];
      const userConstraints: HandoffConstraint[] = [];
      const seenConstraintRefs = new Set<string>();
      const boundMessageIds = new Set<string>();
      const inheritedParents = new Set<string>();

      const pushBoundMessage = (
        msg: Message | undefined,
        workId: string,
        bindingSource: HandoffConstraint["bindingSource"],
        expectedRevision?: number,
      ) => {
        if (!msg) return;
        if (expectedRevision !== undefined && msg.revision !== expectedRevision) return;
        const msgParents = this.host.messageOrigins(msg);
        const allowed =
          actor === "user"
            ? true
            : this.host.canReadMessage(actor, msg) && this.host.allowedParents(actor, msgParents, msg.conversationId);
        if (!allowed) return;
        const ref = `message:${msg.id}@${msg.revision}`;
        if (seenConstraintRefs.has(ref)) return;
        const body = messagePlainText(msg);
        if (!body) return;
        seenConstraintRefs.add(ref);
        boundMessageIds.add(msg.id);
        for (const p of msgParents) inheritedParents.add(p);
        userConstraints.push({
          ref,
          messageId: msg.id,
          revision: msg.revision,
          roomId: msg.conversationId,
          senderId: msg.senderId,
          excerpt: body.slice(0, 280),
          authoritative: true,
          bindingSource,
          workId,
        });
      };

      const audienceByWorkId = new Map<string, ReturnType<WorkViews["audienceProgress"]>>();
      for (const w of targetWorks) {
        const audience = this.views.audienceProgress(actor, w);
        audienceByWorkId.set(w.workId, audience);
        objectives.push({
          workId: w.workId,
          revision: w.revision,
          roomId: w.roomId,
          objective: w.objective,
          state: audience.state,
          control: w.control,
        });
        if (w.roomRequest) {
          pushBoundMessage(this.host.sourceMessage(w.roomRequest.messageId), w.workId, "room_request", w.roomRequest.revision);
        }
        for (const st of w.steps) {
          const curAttempt = active(w, st);
          const canSeeStep =
            actor === "user" || this.access.owns(actor, w) || (curAttempt ? this.access.canReadAttempt(actor, w, curAttempt) : false);
          if (!canSeeStep) continue;
          for (const src of st.sources ?? []) {
            if ("messageId" in src) {
              pushBoundMessage(this.host.sourceMessage(src.messageId), w.workId, "step_source", src.revision);
            }
          }
          if (curAttempt) {
            for (const inp of curAttempt.inputs) {
              if (!this.publications.available(inp)) continue;
              if (actor !== "user" && !this.host.allowedParents(actor, inp.resources ?? [], w.roomId)) continue;
              if (inp.attachment) {
                pushBoundMessage(
                  this.host.sourceMessage(inp.attachment.messageId),
                  w.workId,
                  "attempt_input",
                  inp.attachment.revision,
                );
              } else if (inp.ref.startsWith("message:")) {
                const at = inp.ref.lastIndexOf("@");
                const mid = at > 8 ? inp.ref.slice(8, at) : "";
                const rev = at > 8 ? Number(inp.ref.slice(at + 1)) : undefined;
                if (mid) pushBoundMessage(this.host.sourceMessage(mid), w.workId, "attempt_input", rev);
              }
            }
          }
        }
        // Answered clarification history is strictly owner-only (aligned with work-views.ts:453-463, ui-check / UX-B2-01).
        if (actor === "user" || this.access.owns(actor, w)) {
          for (const q of w.questions ?? []) {
            if (!q.answer) continue;
            const ref = `clarification:${w.workId}:${q.id}`;
            if (seenConstraintRefs.has(ref)) continue;
            seenConstraintRefs.add(ref);
            userConstraints.push({
              ref,
              messageId: q.id,
              revision: w.revision,
              roomId: w.roomId,
              senderId: "user",
              excerpt: `${q.question}: ${q.answer.text}`.slice(0, 280),
              authoritative: true,
              bindingSource: "clarification_answer",
              workId: w.workId,
            });
          }
        }
      }

      // 2. Separate non-authoritative room references into:
      //    (a) `relatedRoomReferences`: matched via Keelbay's lexical/CJK `rankVisible` against target work objectives/steps
      //    (b) `recentRoomContext`: bounded recent unbound room context (explicitly `authoritative: false`)
      const relatedRoomReferences: HandoffRoomReference[] = [];
      const recentRoomContext: HandoffRoomReference[] = [];
      const targetWorkIds = new Set(targetWorks.map((w) => w.workId));
      const dispatchMeta = (msg: Message): HandoffRoomReference["dispatch"] =>
        msg.dispatch
          ? {
              module: msg.dispatch.module,
              ref: msg.dispatch.ref,
              ...(msg.dispatch.module === "work" && msg.traceId.startsWith("work_")
                ? { workId: msg.traceId.slice(5) }
                : {}),
            }
          : undefined;
      const authorizedUnboundMsgs: Array<{ msg: Message; text: string; parents: string[] }> = [];
      // dag-ui / v1.1.1-check: Exclude unbound room messages matching withdrawn/rejected memories across
      // room/project/workspace scopes, multi-line ledger entries, and withdrawn msgParents (including owner).
      const briefProjectIds = new Set<string>();
      if (input.projectId) briefProjectIds.add(input.projectId);
      for (const w of targetWorks) if (w.project?.id) briefProjectIds.add(w.project.id);
      const withdrawnFilter = createWithdrawnMessageFilter(this.host, actor, roomIds, briefProjectIds);
      for (const rid of [...roomIds].sort()) {
        for (const msg of this.host.bus.messagePage(rid, 60).messages) {
          if (boundMessageIds.has(msg.id)) continue;
          // supply-check: Never surface internal Work dispatch packets (agent prompt text) into HandoffBrief room references.
          if (msg.dispatch) continue;
          const msgParents = this.host.messageOrigins(msg);
          const allowed =
            actor === "user"
              ? true
              : this.host.canReadMessage(actor, msg) && this.host.allowedParents(actor, msgParents, msg.conversationId);
          if (!allowed) continue;
          const body = messagePlainText(msg);
          if (!body) continue;
          if (withdrawnFilter.isWithdrawn(msg, body, msgParents)) continue;
          authorizedUnboundMsgs.push({ msg, text: body, parents: msgParents });
        }
      }

      const relatedIds = new Set<string>();
      const verbatimUserAnchors = userWords(
        authorizedUnboundMsgs.map((e) => ({ senderId: e.msg.senderId, text: e.text })),
        1024,
      );
      const queryText = [
        ...targetWorks.flatMap((w) => [w.objective, ...w.steps.map((s) => s.title)]),
        ...(targetWorks.length === 0 ? verbatimUserAnchors : []),
      ]
        .join(" ")
        .trim();
      if (queryText && authorizedUnboundMsgs.length > 0) {
        const docs: SearchDocument<{ msg: Message; text: string; parents: string[] }>[] = authorizedUnboundMsgs.map((entry) => ({
          key: `message:${entry.msg.id}@${entry.msg.revision}`,
          text: entry.text,
          value: entry,
        }));
        for (const hit of rankVisible(docs, queryText, undefined, { general: true }).hits.slice(0, 6)) {
          relatedIds.add(hit.value.msg.id);
          for (const p of hit.value.parents) inheritedParents.add(p);
          const dm = dispatchMeta(hit.value.msg);
          relatedRoomReferences.push({
            ref: `message:${hit.value.msg.id}@${hit.value.msg.revision}`,
            messageId: hit.value.msg.id,
            revision: hit.value.msg.revision,
            roomId: hit.value.msg.conversationId,
            senderId: hit.value.msg.senderId,
            excerpt: hit.value.text.slice(0, 280),
            authoritative: false,
            relation: "matched_room_reference",
            ...(dm ? { dispatch: dm } : {}),
            matchReason: hit.reason,
            relevanceScore: Number(hit.score.toFixed(6)),
          });
        }
      }
      for (const entry of authorizedUnboundMsgs
        .filter((e) => !relatedIds.has(e.msg.id))
        .slice(-5)
        .reverse()) {
        for (const p of entry.parents) inheritedParents.add(p);
        const dm = dispatchMeta(entry.msg);
        recentRoomContext.push({
          ref: `message:${entry.msg.id}@${entry.msg.revision}`,
          messageId: entry.msg.id,
          revision: entry.msg.revision,
          roomId: entry.msg.conversationId,
          senderId: entry.msg.senderId,
          excerpt: entry.text.slice(0, 280),
          authoritative: false,
          relation: "recent_room_context",
          ...(dm ? { dispatch: dm } : {}),
        });
      }

      // 3. Per-step status, blockers, deliveries (with revoked/unavailable folding), open objections,
      //    and directly executable `requiredOriginals` coordinates (`contract-check`).
      const steps: HandoffStepStatus[] = [];
      const deliveries: HandoffDeliveryEntry[] = [];
      const openReviewObjections: HandoffObjection[] = [];
      const requiredOriginals: HandoffOriginalIndexEntry[] = [];
      const originalByKey = new Map<string, HandoffOriginalIndexEntry>();
      const pushOrMergeOriginal = (key: string, entry: HandoffOriginalIndexEntry) => {
        const existing = originalByKey.get(key);
        const incomingRoles = entry.stepRoles?.length ? entry.stepRoles : entry.stepRole ? [entry.stepRole] : [];
        if (!existing) {
          const seeded: HandoffOriginalIndexEntry = {
            ...entry,
            ...(incomingRoles.length ? { stepRoles: [...new Set(incomingRoles)] } : {}),
          };
          originalByKey.set(key, seeded);
          requiredOriginals.push(seeded);
          return;
        }
        const merged = new Set(existing.stepRoles ?? (existing.stepRole ? [existing.stepRole] : []));
        for (const r of incomingRoles) merged.add(r);
        existing.stepRoles = [...merged].sort((a, b) => (a === "impl" ? 0 : a === "review" ? 1 : 2) - (b === "impl" ? 0 : b === "review" ? 1 : 2));
        if (existing.sourceKind !== "work_output" && entry.sourceKind === "work_output") {
          existing.sourceKind = entry.sourceKind;
          existing.openArgs = entry.openArgs;
          existing.attemptId = entry.attemptId;
          existing.stepId = entry.stepId;
          existing.stepTitle = entry.stepTitle;
          existing.stepRole = entry.stepRole;
        }
      };

      for (const w of targetWorks) {
        // Reuse single authoritative per-actor progress & acceptance status from WorkViews.audienceProgress
        // (contract-check / MCA-B2V2-P1-1 / Codex pg-v3-0842).
        const audience = audienceByWorkId.get(w.workId) ?? this.views.audienceProgress(actor, w);
        const derived = this.views.deriveForWork(w);
        const accepted = audience.effectiveAccepted;
        const userDecision = audience.userDecision;

        for (const s of derived.steps) {
          const a = s.attempt;
          const canSeeStep =
            actor === "user" || this.access.owns(actor, w) || (a ? this.access.canReadAttempt(actor, w, a) : false);
          if (!canSeeStep) continue;

          const assigneeSession = this.host.bus.sessions.get(s.step.assignee.sessionId);
          steps.push({
            workId: w.workId,
            workRevision: w.revision,
            stepId: s.step.id,
            title: s.step.title,
            assigneeSessionId: s.step.assignee.sessionId,
            ...(assigneeSession?.alias ? { assigneeAlias: assigneeSession.alias } : {}),
            status: s.status,
            ...(s.blocker ? { blocker: s.blocker.code } : {}),
            ...(userDecision ? { userDecision } : {}),
          });

          // Helper: mirror `work-reader.ts:363-376` so non-owner callers only receive executable `openArgs`
          // when `keelbay_work_open` will actually permit opening this attempt (ui-check).
          const canOpenAttempt = (att: Attempt): boolean => {
            if (actor === "user" || this.access.owns(actor, w)) return true;
            return Boolean(
              s.step.current === att.id &&
                s.step.assignee.sessionId === actor &&
                w.control === "active" &&
                this.access.authorizedForAttempt(w, s.step, att) &&
                this.access.isValid(w, s.step, att) &&
                ["submitted", "uncertain", "dispatching"].includes(this.access.delivery(att)?.state ?? ""),
            );
          };

          // Active attempt outputs (folding revoked/unavailable without leaking title/content!).
          if (a?.items) {
            for (const item of a.items) {
              const readable =
                this.access.canReadOutputItem(actor, w, a, item) &&
                this.publications.available(item) &&
                (actor === "user" || this.host.allowedParents(actor, item.resources ?? [], w.roomId));
              if (!readable) {
                deliveries.push({
                  workId: w.workId,
                  stepId: s.step.id,
                  ref: item.ref,
                  status: "revoked_or_unavailable",
                  folded: true,
                });
                continue;
              }
              for (const p of item.resources ?? []) inheritedParents.add(p);
              const h = hashOf(item);
              const size = originalSize(item);
              const name = item.file?.name ?? item.name;
              deliveries.push({
                workId: w.workId,
                stepId: s.step.id,
                attemptId: a.id,
                ref: item.ref,
                name,
                kind: item.kind ?? "text",
                contentHash: h,
                status: "valid",
                accepted,
                ...(audience.acceptanceStatus !== "none"
                  ? { acceptanceStatus: audience.acceptanceStatus }
                  : {}),
                folded: false,
              });
              const stepRole: "impl" | "review" = s.step.requireInputReview || /(review|audit|verify)/i.test(s.step.id) ? "review" : "impl";
              const dedupKey = `work::${w.workId}::${item.ref}::${h}`;
              if (canOpenAttempt(a)) {
                pushOrMergeOriginal(dedupKey, {
                  ref: item.ref,
                  name,
                  byteSize: size,
                  hash: h,
                  sourceKind: "work_output",
                  readWith: "keelbay_work_open",
                  openArgs: workOpenArgs(w.workId, a.id, item),
                  workId: w.workId,
                  attemptId: a.id,
                  stepId: s.step.id,
                  stepTitle: s.step.title,
                  stepRole,
                  stepRoles: [stepRole],
                });
              }
            }
          }

          // Collect open review objections & gaps on active attempts (strictly gated by `allowedParents` on feedback sources).
          if (a?.items && !a.review?.overrideChanges) {
            const fbParents = [...new Set(a.items.flatMap((item) => item.resources ?? []))];
            const canReadFeedback = actor === "user" || this.host.allowedParents(actor, fbParents, w.roomId);
            if (canReadFeedback) {
              if (a.reviewGap) {
                for (const p of fbParents) inheritedParents.add(p);
                openReviewObjections.push({
                  kind: "review_gap",
                  workId: w.workId,
                  stepId: s.step.id,
                  attemptId: a.id,
                  reviewGap: a.reviewGap,
                });
              }
              for (const cr of a.changeRequests ?? []) {
                for (const p of fbParents) inheritedParents.add(p);
                openReviewObjections.push({
                  kind: "change_request",
                  workId: w.workId,
                  stepId: s.step.id,
                  attemptId: a.id,
                  ref: cr.ref,
                  reason: cr.reason,
                  ...(cr.quote ? { quote: cr.quote } : {}),
                });
              }
            }
          }

          // Index ALL active attempt inputs (`attachment:*`, `message:*`, `output:*`, `release:*`)
          // using the authoritative Work open contract (`keelbay_work_open` + exact `openArgs`, contract-check / ui-check).
          const liveAttempt = active(w, s.step);
          const inputStepRole: "impl" | "review" =
            s.step.requireInputReview || /(review|audit|verify)/i.test(s.step.id) ? "review" : "impl";
          if (liveAttempt && this.access.canReadAttempt(actor, w, liveAttempt) && canOpenAttempt(liveAttempt)) {
            for (const inp of liveAttempt.inputs) {
              if (!this.publications.available(inp)) continue;
              if (actor !== "user" && !this.host.allowedParents(actor, inp.resources ?? [], w.roomId)) continue;
              for (const p of inp.resources ?? []) inheritedParents.add(p);
              const h = hashOf(inp);
              const dedupKey = `work::${w.workId}::${inp.ref}::${h}`;
              pushOrMergeOriginal(dedupKey, {
                ref: inp.ref,
                name: inp.file?.name ?? inp.name,
                byteSize: originalSize(inp),
                hash: h,
                sourceKind: "work_input",
                readWith: "keelbay_work_open",
                openArgs: workOpenArgs(w.workId, liveAttempt.id, inp),
                workId: w.workId,
                attemptId: liveAttempt.id,
                stepId: s.step.id,
                stepTitle: s.step.title,
                stepRole: inputStepRole,
                stepRoles: [inputStepRole],
              });
            }
          } else if (!liveAttempt && actor === "user") {
            // Pre-dispatch owner review attachments also open via `keelbay_work_open` with `(stepId, reviewedInputDigest)`.
            const review = this.views.approval(w, s.step, s.status);
            if (review) {
              for (const inp of review.inputs) {
                if (!inp.attachment || !this.publications.available(inp)) continue;
                const h = hashOf(inp);
                const dedupKey = `pending::${w.workId}::${s.step.id}::${review.digest}::${inp.ref}::${h}`;
                pushOrMergeOriginal(dedupKey, {
                  ref: inp.ref,
                  name: inp.file?.name ?? inp.name,
                  byteSize: originalSize(inp),
                  hash: h,
                  sourceKind: "pending_attachment",
                  readWith: "keelbay_work_open",
                  openArgs: {
                    workId: w.workId,
                    stepId: s.step.id,
                    reviewedInputDigest: review.digest,
                    ref: inp.ref,
                    format: preferredOpenFormat(inp),
                  },
                  workId: w.workId,
                  stepId: s.step.id,
                  stepTitle: s.step.title,
                  stepRole: inputStepRole,
                  stepRoles: [inputStepRole],
                });
              }
            }
          }
        }
      }

      const projectIds = new Set<string>();
      if (input.projectId) projectIds.add(input.projectId);
      for (const w of targetWorks) {
        if (w.project?.id) projectIds.add(w.project.id);
      }
      const learning = this.host.service<Registry>("learning");
      const activeMemoryIdSet = new Set<string>();
      const scopedSessionIds = new Set<string>();
      if (actor === "user") {
        for (const w of targetWorks) {
          for (const st of w.steps) scopedSessionIds.add(st.assignee.sessionId);
        }
        for (const rid of roomIds) {
          for (const s of this.host.bus.sessions.values()) {
            if (!s.archivedAt && this.host.member(rid, s.id)) scopedSessionIds.add(s.id);
          }
        }
      }
      if (learning) {
        for (const cur of learning.activeMemories()) {
          const inBriefScope =
            cur.scope.kind === "workspace" ||
            (cur.scope.kind === "room" && Boolean(cur.scope.id) && roomIds.has(cur.scope.id!)) ||
            (cur.scope.kind === "project" && Boolean(cur.scope.id) && projectIds.has(cur.scope.id!)) ||
            (cur.scope.kind === "session" &&
              (cur.scope.id === actor || (actor === "user" && Boolean(cur.scope.id) && scopedSessionIds.has(cur.scope.id!))));
          if (!inBriefScope) continue;
          if (actor !== "user") {
            const readScope = {
              ...(cur.scope.kind === "room" && cur.scope.id ? { roomId: cur.scope.id } : {}),
              ...(cur.scope.kind === "project" && cur.scope.id ? { projectId: cur.scope.id } : {}),
            };
            if (!learning.canRead(cur, actor, readScope)) continue;
            if (!learning.recall.userCardAllowed(cur, { actor, ...readScope, query: "" })) continue;
          }
          activeMemoryIdSet.add(cur.id);
        }
        for (const p of inheritedParents) {
          const pv = learning.parent(p) ?? learning.version(p);
          if (pv && pv.mode === "memory") activeMemoryIdSet.add(pv.id);
        }
      }
      // supply-check: Keep activeMemoryIds strictly aligned with `keelbay_handoff_brief_check` max(512)
      // so verify calls NEVER contradict build() with 422.
      const allActiveMemoryIds = [...activeMemoryIdSet].sort();
      const activeMemoryIds = allActiveMemoryIds.slice(0, 512);
      const memoriesTruncated = allActiveMemoryIds.length > 512;

      if (actor !== "user" && inheritedParents.size > 0) {
        this.host.inherit(actor, inheritedParents, "handoff_brief");
      }

      const payload: Omit<HandoffBrief, "summaryTaint"> & { budgetTruncated?: boolean; memoriesTruncated?: boolean } = {
        derivedOnly: true as const,
        anchor: {
          scope: {
            ...(input.projectId ? { projectId: input.projectId } : {}),
            ...(input.roomId ? { roomId: input.roomId } : {}),
            ...(input.workId ? { workId: input.workId } : {}),
          },
          policyEpoch,
          observedAt,
        },
        objectives,
        userConstraints,
        relatedRoomReferences,
        recentRoomContext,
        steps,
        deliveries,
        openReviewObjections,
        requiredOriginals,
        ...(memoriesTruncated ? { memoriesTruncated: true } : {}),
      };

      // supply-check: Built-in <= 14 KiB pre-commit budget (leaves headroom for summaryTaint so MCP 16 KiB
      // guardrail never destroys HandoffBrief into an empty stub, and summaryDigest always matches delivered JSON).
      const MAX_BRIEF_TOTAL_BYTES = 14 * 1024;
      const estimatedTaintBytes = Buffer.byteLength(
        JSON.stringify({
          summaryDigest: "0".repeat(64),
          sourceMemoryIds: activeMemoryIds,
          policyEpoch,
          createdAt: observedAt,
          tainted: false,
        }),
        "utf8",
      );
      const maxPayloadBytes = Math.max(2048, MAX_BRIEF_TOTAL_BYTES - estimatedTaintBytes - 128);
      let trimmed = false;
      const payloadSize = () => Buffer.byteLength(JSON.stringify(payload), "utf8");
      const shrinkArr = (arr: unknown[], minLen = 0) => {
        while (arr.length > minLen && payloadSize() > maxPayloadBytes) {
          arr.pop();
          trimmed = true;
        }
      };
      if (payloadSize() > maxPayloadBytes) shrinkArr(payload.recentRoomContext, 0);
      if (payloadSize() > maxPayloadBytes) shrinkArr(payload.relatedRoomReferences, 0);
      if (payloadSize() > maxPayloadBytes) shrinkArr(payload.requiredOriginals, 1);
      if (payloadSize() > maxPayloadBytes) shrinkArr(payload.deliveries, 1);
      if (payloadSize() > maxPayloadBytes) shrinkArr(payload.steps, 1);
      if (payloadSize() > maxPayloadBytes) shrinkArr(payload.userConstraints, 1);
      if (payloadSize() > maxPayloadBytes) shrinkArr(payload.openReviewObjections, 1);
      if (payloadSize() > maxPayloadBytes) shrinkArr(payload.objectives, 1);
      if (trimmed) payload.budgetTruncated = true;

      const summaryTaint = buildSummaryTaint(JSON.stringify(payload), activeMemoryIds, policyEpoch);
      return {
        ...payload,
        summaryTaint,
      };
    });
  }

  evaluateBriefTaint(brief: Pick<HandoffBrief, "summaryTaint">): { tainted: boolean; reasons: string[] } {
    return this.host.withinRead(() => {
      const currentPolicyEpoch = this.host.store.provenance.epoch;
      const learning = this.host.service<Registry>("learning");
      const withdrawnIds = new Set<string>();
      const activeMemoryIds = new Set<string>();
      if (learning) {
        for (const v of learning.allVersions()) {
          if (v.mode !== "memory") continue;
          const st = learning.status(v);
          if (st === "withdrawn" || st === "rejected" || st === "retired") {
            withdrawnIds.add(v.id);
          } else if (st === "current" && learning.usable(v)) {
            activeMemoryIds.add(v.id);
          }
        }
      }
      const live = { withdrawnIds, activeMemoryIds, currentPolicyEpoch };
      const evaluation = evaluateSummaryTaint(brief.summaryTaint, live);
      return { tainted: isSummaryTainted(brief.summaryTaint, live), reasons: evaluation.reasons };
    });
  }

  isBriefTainted(brief: Pick<HandoffBrief, "summaryTaint">): boolean {
    return this.evaluateBriefTaint(brief).tainted;
  }

  register() {
    this.host.provideNamed("handoff-brief", this);
    this.host.tool(
      "keelbay_handoff_brief",
      "Derive a strictly read-only HandoffBrief separating authoritative bound work constraints, relevant room references, unbound recent context, step blockers, valid/folded delivery hashes, open review objections, and directly executable original open coordinates.",
      handoffBriefSchema,
      true,
      (actor, input) => this.build(actor, input),
    );
    this.host.tool(
      "keelbay_handoff_brief_check",
      "Check whether a previously derived HandoffBrief summaryTaint is still fresh or has been tainted by memory withdrawal or policyEpoch drift.",
      z.strictObject({
        summaryTaint: z.strictObject({
          summaryDigest: z.string().min(1).max(128),
          sourceMemoryIds: z.array(id).max(512),
          policyEpoch: z.int().nonnegative(),
          createdAt: z.string().min(1).max(64),
          tainted: z.boolean(),
        }),
      }),
      true,
      (_, input) => {
        const evaluation = this.evaluateBriefTaint({ summaryTaint: input.summaryTaint });
        return {
          tainted: this.isBriefTainted({ summaryTaint: input.summaryTaint }),
          reasons: evaluation.reasons,
        };
      },
      (actor) => actor === "user",
    );
  }
}
