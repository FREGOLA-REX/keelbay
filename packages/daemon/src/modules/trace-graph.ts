import type { AcceptanceState, Message } from "@keelbay/core";
import { z } from "zod";
import { id, requireThat, text, type Host } from "./host.js";
import type { Context } from "./context.js";
import { messagePlainText, workOpenArgs } from "./handoff-brief.js";
import type { Attempt, Work } from "./model.js";
import { hashOf, originalSize, type Publications } from "./publications.js";
import { rankVisible, thenMap, type SearchDocument } from "./retrieval.js";
import type { WorkAccess } from "./work-access.js";
import type { WorkAcceptance } from "./work-acceptance.js";
import { returnRef } from "./work-dispatch.js";
import type { WorkReleases } from "./work-releases.js";
import type { WorkViews } from "./work-views.js";

/** Strictly distinguishes epistemic authority across graph edges and fallback hits (`§6.4 #5`). */
export type TraceEpistemicStatus =
  | "recommended"
  | "dispatched"
  | "self_reported"
  | "delivered"
  | "accepted"
  | "missing";

export type TraceEdgeNode = {
  kind: "work" | "attempt" | "output" | "acceptance" | "release" | "message";
  status: TraceEpistemicStatus;
  ref: string;
  projectId?: string;
  roomId?: string;
  traceId?: string;
  workId?: string;
  workRevision?: number;
  stepId?: string;
  attemptId?: string;
  acceptanceStatus?: AcceptanceState;
  releaseId?: string;
  contentHash?: string;
  byteSize?: number;
  summary: string;
  readWith?: "keelbay_work_open" | "keelbay_read";
  openArgs?: Record<string, unknown>;
  matchedVia: "graph_edge" | "hybrid_fallback";
  score?: number;
};

export type TraceResolveResponse = {
  derivedOnly: true;
  resolutionPath: "graph_edge" | "hybrid_fallback" | "empty";
  policyEpoch: number;
  observedAt: string;
  query?: string;
  items: TraceEdgeNode[];
  countsByStatus: Record<TraceEpistemicStatus, number>;
};

export const traceResolveSchema = z.strictObject({
  projectId: id.optional(),
  roomId: id.optional(),
  traceId: id.optional(),
  workId: id.optional(),
  query: text.max(1000).optional(),
  limit: z.int().min(1).max(30).default(12),
});

const UUID_RE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ENVELOPE_HEADER_RE =
  /(?:^|\n)(?:From: [^\n]+\n+|\[来自 [^\]]+\]\n+)?\[(?:Original message|原始消息) · v\d+ · [^\]\s]+\](?:\n(?:From: [^\n]+\n|\[来自 [^\]]+\]\n)?| )?/gu;
const ENVELOPE_FOOTER_RE = /\n{1,2}\[(?:Artifacts|How to reply|产物引用|回复方式)\][\s\S]*$/u;
const WORK_UUID_PREFIX_RE = new RegExp(
  `(?:^|\\n|\\s)Work\\s+(?:${UUID_RE}|work_[A-Za-z0-9_-]+)\\s*(?:·|:)\\s*(?:step\\s+[^·\\n]+\\s*·\\s*attempt\\s+(?:${UUID_RE}|[A-Za-z0-9_-]+)\\s*·?\\s*)?`,
  "giu",
);
const INTERNAL_ACCESS_REF_RE = new RegExp(
  [
    // Opaque `keelbay_read` / `reference()` tokens: `<base64url>.<grantId?>.<sha256>`
    `\\b[A-Za-z0-9_-]{4,}\\.(?:${UUID_RE})?\\.[0-9a-f]{64}\\b`,
    // Internal grant / handoff / source / message / output / module-message references
    `\\b(?:grant|handoff):(?:${UUID_RE}|[A-Za-z0-9_:-]{6,})\\b`,
    `\\b(?:source|orig):[0-9a-f]{32,64}\\b`,
    `\\b(?:message|msg):(?:msg_(?:module|web)_|${UUID_RE})[^\\s,;\\)\\]）]*`,
    `\\bmsg_(?:module|web)_[A-Za-z0-9_-]+\\b`,
    `\\boutput:(?:${UUID_RE})\\/[^\\s,;\\)\\]）]+`,
  ].join("|"),
  "gu",
);

function clipUtf16Safe(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const budget = Math.max(1, maxLen - 1);
  let end = budget;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  const safeBudget = end;
  // Avoid mid-word ASCII clipping (e.g. `before` -> `bef`, `dag-ui`): back up to a clean boundary
  // when the cut falls inside a Latin/numeric token and a boundary sits within the trailing 35%.
  if (end < text.length && /[A-Za-z0-9]/.test(text[end - 1] ?? "") && /[A-Za-z0-9]/.test(text[end] ?? "")) {
    const minEnd = Math.floor(budget * 0.65);
    for (let i = end - 1; i >= minEnd; i -= 1) {
      if (/[\s,，、;:：。！？!?.()[\]{}/-]/.test(text[i]!)) {
        end = i;
        break;
      }
    }
  }
  const clipped = text.slice(0, end).replace(/[\s,，、:：;；·—-]+$/u, "").trimEnd();
  // v1.1.1-check: Fallback uses surrogate-safe `safeBudget` (never raw `budget`) to avoid unpaired UTF-16 surrogates.
  const fallback = safeBudget > 0 ? text.slice(0, safeBudget).trimEnd() : "";
  return `${clipped || fallback}…`;
}

/**
 * Strip Keelbay internal protocol headers (`[Original message|原始消息 · vN · ...]`),
 * compiled footer blocks, UUID-like `Work <uuid> · ` prefixes, and internal access/grant refs
 * while preserving ordinary EN/ZH business text and readable work titles (`MCA-PG-C1V2-06`).
 */
export function sanitizeTraceSummary(raw: string, maxLen = 220): string {
  if (!raw) return "";
  let s = raw.replace(/\r\n/g, "\n");
  const hadEnvelope = /\[(?:Original message|原始消息) · v\d+ · [^\]\s]+\]/u.test(s);
  s = s.replace(ENVELOPE_HEADER_RE, "\n");
  if (hadEnvelope) {
    s = s.replace(ENVELOPE_FOOTER_RE, "");
  }
  s = s.replace(WORK_UUID_PREFIX_RE, " ");
  s = s.replace(INTERNAL_ACCESS_REF_RE, "");
  s = s.replace(/\b(?:ref|grant|source|handoff)\s*=\s*(?=[,;\s)\]）]|$)/giu, "");
  s = s.replace(/\(\s*\)|\[\s*\]/g, "");
  s = s.replace(/[ \t]{2,}/g, " ").replace(/\n{2,}/g, "\n").trim();
  s = s.replace(/^[·:,\-–—]\s+/u, "").trim();
  return clipUtf16Safe(s, maxLen);
}

function emptyCounts(): Record<TraceEpistemicStatus, number> {
  return {
    recommended: 0,
    dispatched: 0,
    self_reported: 0,
    delivered: 0,
    accepted: 0,
    missing: 0,
  };
}

function classifyStepOutputStatus(
  w: Work,
  attempt: Attempt | undefined,
  effectiveAccepted: boolean,
  stepStatus: string,
  hasAvailableItem: boolean,
): TraceEpistemicStatus {
  if (w.control === "cancelled") return "missing";
  if (!attempt) return stepStatus === "pending" || stepStatus === "ready" ? "recommended" : "missing";
  if (effectiveAccepted && hasAvailableItem) return "accepted";
  if (attempt.items?.length) return hasAvailableItem ? "delivered" : "missing";
  if (attempt.turnEnded && !attempt.items?.length) return "missing";
  if (["assignment_sent", "dispatching", "queued", "held", "awaiting_submission"].includes(stepStatus)) {
    return "dispatched";
  }
  return "missing";
}

function matchesWorkDispatchRef(dispatchRef: string, attempt: Attempt): boolean {
  return (
    dispatchRef === attempt.id ||
    dispatchRef === returnRef(attempt, false) ||
    dispatchRef === returnRef(attempt, true)
  );
}

/**
 * Graph-First Fuzzy Traceability (`§6.4 #5`):
 * Resolves cross-session historical items along authoritative edges FIRST:
 *   `Project -> Room -> traceId -> Work -> Revision -> Attempt -> Output / Acceptance / Release`
 * Falls back to authorized hybrid FTS5+MLX retrieval (`Context.searchPrepared`) ONLY when
 * authoritative edges yield no match, while strictly separating
 * `recommended / dispatched / self_reported / delivered / accepted / missing`.
 */
export class TraceGraphService {
  constructor(
    private readonly host: Host,
    private readonly works: Map<string, Work>,
    private readonly access: WorkAccess,
    private readonly views: WorkViews,
    private readonly publications: Publications,
    private readonly acceptance: WorkAcceptance,
    private readonly releases: WorkReleases,
  ) {}

  resolve(actor: string, input: z.output<typeof traceResolveSchema>): TraceResolveResponse | Promise<TraceResolveResponse> {
    requireThat(
      Boolean(input.projectId || input.roomId || input.traceId || input.workId || input.query),
      "trace_scope_required",
      422,
    );
    const observedAt = new Date().toISOString();
    const policyEpoch = this.host.store.provenance.epoch;
    const context = this.host.service<Context>("context");

    // 1) Resolve authorized candidate rooms & works strictly within caller's live authority.
    const allowedRooms = new Set<string>();
    if (input.projectId) {
      const proj = context?.activeProject(input.projectId);
      requireThat(proj, "unavailable", 404);
      for (const src of proj.sources) {
        if (actor === "user" || this.host.member(src, actor) || context?.scopes(actor, { projectId: input.projectId, source: src }).length) {
          allowedRooms.add(src);
        }
      }
    }
    if (input.roomId) {
      const conv = this.host.bus.conversations.get(input.roomId);
      requireThat(conv, "unavailable", 404);
      if (actor !== "user") {
        const hasAccess =
          Boolean(this.host.member(input.roomId, actor)) ||
          Boolean(context?.scopes(actor, { roomId: input.roomId }).some((s) => s.source === input.roomId));
        requireThat(hasAccess, "purpose_denied", 403);
      }
      if (input.projectId) {
        // W14-DEFECT-01: Strictly intersect `projectId` and `roomId` (never union out-of-project rooms).
        if (allowedRooms.has(input.roomId)) {
          allowedRooms.clear();
          allowedRooms.add(input.roomId);
        } else {
          allowedRooms.clear();
        }
      } else {
        allowedRooms.add(input.roomId);
      }
    }

    // Resolve traceId -> authorized workIds & trace messages.
    const scopeFilteredByRooms = Boolean(input.projectId || input.roomId);
    const canReadScopedMessage = (msg: Message): boolean => {
      if (input.roomId && msg.conversationId !== input.roomId) return false;
      if (scopeFilteredByRooms && !allowedRooms.has(msg.conversationId)) return false;
      return (
        actor === "user" ||
        (this.host.canReadMessage(actor, msg) &&
          this.host.allowedParents(actor, msg.derivedFrom ?? [], msg.conversationId))
      );
    };
    // W14-DEFECT-02: Bound `linkedByInput` strictly to attempts visible to `actor` AND source messages passing
    // the exact room/project scope, `canReadMessage`, and `allowedParents` checks (eliminates traceId oracle).
    const isLinkedByAuthorizedInput = (w: Work | undefined): boolean => {
      if (!w || !input.traceId) return false;
      const canOwn = actor === "user" || this.access.owns(actor, w);
      return w.attempts.some((a) => {
        if (!canOwn && !this.access.canReadAttempt(actor, w, a)) return false;
        return a.inputs.some((inp) => {
          const mid = inp.attachment?.messageId;
          if (!mid) return false;
          const srcMsg = this.host.sourceMessage(mid);
          return Boolean(srcMsg && srcMsg.traceId === input.traceId && canReadScopedMessage(srcMsg));
        });
      });
    };

    const traceWorkIds = new Set<string>();
    const traceMessages: TraceEdgeNode[] = [];
    if (input.traceId) {
      // Indexed `messages_by_trace` lookup (`P1-PG-C1-06`): never full-scan 100k+ messages!
      const msgs = this.host.bus.messagesForTrace(input.traceId);
      for (const msg of msgs) {
        if (!canReadScopedMessage(msg)) continue;
        const body = messagePlainText(msg);
        if (msg.dispatch?.module === "work") {
          for (const w of this.works.values()) {
            // W14-OBS-P3-03: Exact / delimiter-bounded attempt dispatch ref matching (never substring `.includes()`).
            if (w.roomId === msg.conversationId && w.attempts.some((a) => matchesWorkDispatchRef(msg.dispatch!.ref, a))) {
              traceWorkIds.add(w.workId);
            }
          }
        }
        if (msg.acceptanceRef) traceWorkIds.add(msg.acceptanceRef.workId);
        // P2-PG-C1-08 & MCA-PG-C1V2-06: zero natural-language regex guessing — ordinary agent chat without a formal
        // Work/Proposal/Acceptance object is strictly `"self_reported"`, with internal protocol wrappers stripped.
        const isFormalAcceptance = Boolean(msg.acceptanceRef);
        if (!isFormalAcceptance && msg.source === "agent" && body) {
          const cleanSummary = sanitizeTraceSummary(body);
          if (cleanSummary) {
            traceMessages.push({
              kind: "message",
              status: "self_reported",
              ref: `message:${msg.id}@${msg.revision}`,
              roomId: msg.conversationId,
              traceId: msg.traceId,
              summary: cleanSummary,
              matchedVia: "graph_edge",
            });
          }
        }
      }
    }

    // Collect authorized Works along authoritative graph edges: Project -> Room -> traceId -> Work -> Revision -> Attempt -> Output / Acceptance / Release.
    const candidateWorks: Work[] = [];
    if (input.workId) {
      const w = this.works.get(input.workId);
      const linkedByInput = isLinkedByAuthorizedInput(w);
      const projectAllowed = !input.projectId || (
        allowedRooms.has(w?.roomId ?? "") && (!w?.project?.id || w.project.id === input.projectId)
      );
      const traceAllowed = !input.traceId || traceWorkIds.has(input.workId) || linkedByInput;
      if (w && this.access.canReadWork(actor, w) && projectAllowed && traceAllowed &&
        (!input.roomId || (w.roomId === input.roomId && allowedRooms.has(w.roomId)))) {
        candidateWorks.push(w);
      } else {
        // Explicitly requested workId that is missing/revoked/unavailable is surfaced as `missing` (zero metadata leak!).
        const counts = emptyCounts();
        counts.missing = 1;
        return {
          derivedOnly: true,
          resolutionPath: "graph_edge",
          policyEpoch,
          observedAt,
          ...(input.query ? { query: input.query } : {}),
          items: [
            {
              kind: "work",
              status: "missing",
              ref: `work:${input.workId}`,
              workId: input.workId,
              summary: "Requested work is missing, cancelled, or outside active authorization.",
              matchedVia: "graph_edge",
            },
          ],
          countsByStatus: counts,
        };
      }
    } else {
      for (const w of this.works.values()) {
        if (!this.access.canReadWork(actor, w)) continue;
        // v1.1.1-check & W14-DEFECT-01: Strictly enforce intersected `allowedRooms` & project pin.
        if (scopeFilteredByRooms && !allowedRooms.has(w.roomId)) continue;
        if (input.projectId && w.project?.id && w.project.id !== input.projectId) continue;
        if (input.roomId && w.roomId !== input.roomId) continue;
        if (input.traceId && !traceWorkIds.has(w.workId) && !isLinkedByAuthorizedInput(w)) continue;
        candidateWorks.push(w);
      }
    }

    const graphDocs: SearchDocument<TraceEdgeNode>[] = [];
    for (const w of candidateWorks) {
      const audience = this.views.audienceProgress(actor, w);
      const effectiveAccepted = audience.effectiveAccepted;
      const activeAcc = this.acceptance.adopted(w);
      const workReleases = this.releases.forWorkVisibleTo(w.workId, actor);

      // Work-level node (`P1-PG-C1-06`): strictly derive status from redacted `audience.state`
      // (never unredacted `derived.derived.state`) so unsubmitted blind peers cannot observe sibling submissions.
      const workStatus: TraceEpistemicStatus =
        w.control === "cancelled"
          ? "missing"
          : effectiveAccepted
            ? "accepted"
            : audience.state === "delivered" || audience.state === "awaiting_acceptance"
              ? "delivered"
              : audience.state === "working" || audience.state === "awaiting_review"
                ? "dispatched"
                : audience.state === "missing" || audience.state === "failed"
                  ? "missing"
                  : "recommended";
      const workNode: TraceEdgeNode = {
        kind: "work",
        status: workStatus,
        ref: `work:${w.workId}@rev${w.revision}`,
        ...(w.project?.id ? { projectId: w.project.id } : {}),
        roomId: w.roomId,
        workId: w.workId,
        workRevision: w.revision,
        ...(effectiveAccepted && activeAcc
          ? { acceptanceStatus: activeAcc.status }
          : audience.acceptanceStatus && audience.acceptanceStatus !== "none"
            ? { acceptanceStatus: audience.acceptanceStatus }
            : {}),
        summary: `${w.objective} (rev ${w.revision}, state=${audience.state})`,
        matchedVia: "graph_edge",
      };
      graphDocs.push({
        key: workNode.ref,
        title: w.objective,
        text: `${w.workId} ${w.objective} ${audience.steps.map((ds) => ds.step.title).join(" ")}`,
        value: workNode,
      });

      // Step -> Attempt -> Output edges (strictly scoped to redacted `audience.steps` — W14-OBS-P3-02: never fall back past redacted `ds.attempt`!)
      for (const ds of audience.steps) {
        const a = ds.attempt;
        const canSee =
          actor === "user" || this.access.owns(actor, w) || (a ? this.access.canReadAttempt(actor, w, a) : false);
        if (!canSee) continue;
        if (a?.items?.length) {
          for (const item of a.items) {
            const readable =
              this.access.canReadOutputItem(actor, w, a, item) &&
              this.publications.available(item) &&
              (actor === "user" || this.host.allowedParents(actor, item.resources ?? [], w.roomId));
            const status = classifyStepOutputStatus(w, a, effectiveAccepted, ds.status, readable);
            // W14-OBS-P3-01: Gate both `release` classification and `acceptanceStatus` strictly on `readable`.
            const rel = readable ? workReleases.find((r) => r.ref === item.ref && !r.withdrawnAt) : undefined;
            const canOpen = readable && this.access.canOpenWorkFile(actor, w, a, item);
            const displayName = readable ? item.name : "revoked_or_unavailable";
            const node: TraceEdgeNode = {
              kind: rel ? "release" : "output",
              status,
              ref: item.ref,
              ...(w.project?.id ? { projectId: w.project.id } : {}),
              roomId: w.roomId,
              workId: w.workId,
              workRevision: w.revision,
              stepId: ds.step.id,
              attemptId: a.id,
              ...(readable && effectiveAccepted && activeAcc ? { acceptanceStatus: activeAcc.status } : {}),
              ...(rel ? { releaseId: rel.releaseId } : {}),
              ...(readable ? { contentHash: hashOf(item), byteSize: originalSize(item), readWith: "keelbay_work_open" as const } : {}),
              ...(canOpen ? { openArgs: workOpenArgs(w.workId, a.id, item) } : {}),
              summary: readable
                ? `${displayName}: ${sanitizeTraceSummary(item.text ?? "", 180)}`
                : displayName,
              matchedVia: "graph_edge",
            };
            graphDocs.push({
              key: `${w.workId}:${a.id}:${item.ref}`,
              title: displayName,
              text: readable ? `${displayName} ${item.text ?? ""} ${w.objective}` : `${displayName} ${w.objective}`,
              value: node,
            });
          }
        } else {
          const status = classifyStepOutputStatus(w, a, effectiveAccepted, ds.status, false);
          const node: TraceEdgeNode = {
            kind: "attempt",
            status,
            ref: a ? `attempt:${a.id}` : `step:${w.workId}:${ds.step.id}`,
            ...(w.project?.id ? { projectId: w.project.id } : {}),
            roomId: w.roomId,
            workId: w.workId,
            workRevision: w.revision,
            stepId: ds.step.id,
            ...(a ? { attemptId: a.id } : {}),
            summary: `${ds.step.title} (${ds.status})`,
            matchedVia: "graph_edge",
          };
          graphDocs.push({
            key: node.ref,
            title: ds.step.title,
            text: `${ds.step.title} ${w.objective}`,
            value: node,
          });
        }
      }
    }

    for (const tm of traceMessages) {
      graphDocs.push({ key: tm.ref, text: tm.summary, value: tm });
    }

    // Score graph edges when a fuzzy query is given; return direct graph traversal when no query or graph matched!
    let graphHits: TraceEdgeNode[] = [];
    if (input.query) {
      const ranked = graphDocs.length
        ? rankVisible(graphDocs, input.query, undefined, { index: this.host.retrievalIndex() }).hits
        : [];
      graphHits = ranked.slice(0, input.limit).map((h) => ({
        ...h.value,
        score: Number(h.score.toFixed(6)),
      }));
    } else {
      graphHits = graphDocs.slice(0, input.limit).map((d) => d.value);
    }

    if (graphHits.length > 0 || !input.query || !context || (scopeFilteredByRooms && allowedRooms.size === 0)) {
      if (actor !== "user" && graphHits.length > 0) {
        const inheritedParents = new Set<string>();
        for (const item of graphHits) {
          if (item.kind === "message") {
            const messageId = item.ref.match(/^message:([^@]+)/)?.[1];
            const msg = messageId ? this.host.sourceMessage(messageId) : undefined;
            if (msg) for (const parent of this.host.messageOrigins(msg)) inheritedParents.add(parent);
          } else if ((item.kind === "output" || item.kind === "release") && item.workId && item.attemptId) {
            const w = this.works.get(item.workId);
            const att = w?.attempts.find((a) => a.id === item.attemptId);
            const output = att?.items?.find((out) => out.ref === item.ref);
            for (const parent of output?.resources ?? []) inheritedParents.add(parent);
          }
        }
        if (inheritedParents.size) this.host.inherit(actor, inheritedParents, "trace_resolve");
      }
      const counts = emptyCounts();
      for (const item of graphHits) counts[item.status] += 1;
      return {
        derivedOnly: true,
        resolutionPath: graphHits.length > 0 ? "graph_edge" : "empty",
        policyEpoch,
        observedAt,
        ...(input.query ? { query: input.query } : {}),
        items: graphHits,
        countsByStatus: counts,
      };
    }

    // 2) Hybrid FTS5 + MLX Fallback ONLY when authoritative graph edges did not match the query!
    const fallbackOrPromise = context.searchPrepared(actor, {
      query: input.query,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.roomId ? { roomId: input.roomId } : {}),
      limit: input.limit,
    });
    return thenMap(fallbackOrPromise, (prepared): TraceResolveResponse => {
      const fallbackItems: TraceEdgeNode[] = [];
      for (const m of prepared.response.matches.slice(0, input.limit)) {
        const ref = String((m as { ref?: string }).ref ?? "");
        const textExcerpt = String((m as { excerpt?: string; text?: string }).excerpt ?? (m as { text?: string }).text ?? "");
        const msgId = (m as { messageId?: string }).messageId;
        const srcMsg = msgId ? this.host.sourceMessage(msgId) : undefined;
        let status: TraceEpistemicStatus = "self_reported";
        let workId: string | undefined;
        let acceptanceStatus: AcceptanceState | undefined;
        if (srcMsg?.acceptanceRef) {
          workId = srcMsg.acceptanceRef.workId;
          acceptanceStatus = this.acceptance.decision(srcMsg.acceptanceRef);
          status = acceptanceStatus === "active" ? "accepted" : "missing";
        } else {
          // P2-PG-C1-08: ordinary chat fallback hits without formal Work/Acceptance are strictly `"self_reported"`.
          status = "self_reported";
        }
        fallbackItems.push({
          kind: "message",
          status,
          ref: ref || `fallback:${fallbackItems.length}`,
          ...(input.projectId ? { projectId: input.projectId } : {}),
          ...(srcMsg ? { roomId: srcMsg.conversationId, traceId: srcMsg.traceId } : {}),
          ...(workId ? { workId } : {}),
          ...(acceptanceStatus ? { acceptanceStatus } : {}),
          summary: sanitizeTraceSummary(textExcerpt),
          ...(ref ? { readWith: "keelbay_read" as const, openArgs: { ref } } : {}),
          matchedVia: "hybrid_fallback",
        });
      }
      const counts = emptyCounts();
      for (const item of fallbackItems) counts[item.status] += 1;
      return {
        derivedOnly: true,
        resolutionPath: fallbackItems.length > 0 ? "hybrid_fallback" : "empty",
        policyEpoch: this.host.store.provenance.epoch,
        observedAt: new Date().toISOString(),
        query: input.query,
        items: fallbackItems,
        countsByStatus: counts,
      };
    });
  }

  register() {
    this.host.tool(
      "keelbay_trace_resolve",
      "Graph-first fuzzy traceability: resolves historical items along authoritative Project->Room->traceId->Work->Revision->Attempt->Output/Acceptance/Release edges first, falling back to authorized hybrid FTS5+MLX only when edges are absent, strictly distinguishing recommended/dispatched/self_reported/delivered/accepted/missing.",
      traceResolveSchema,
      true,
      (actor, input) => this.resolve(actor, input),
    );
  }
}
