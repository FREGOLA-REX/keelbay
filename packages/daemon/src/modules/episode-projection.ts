import { isUtf8 } from "node:buffer";
import type { ReaderConnection } from "../identity.js";
import { type Context } from "./context.js";
import { canSearchAttachmentContent } from "./context-tools.js";
import type { Host, TurnOrigin } from "./host.js";
import { revisionFor, type Work } from "./model.js";
import { type Publications } from "./publications.js";
import { excerpt } from "./source-text.js";
import type { WorkService } from "./work.js";
import type { WorkAccess } from "./work-access.js";

export type WorkReadAuthority = Pick<WorkAccess, "canReadWork" | "readableSteps" | "canReadAttempt" | "canReadOutputItem" | "canOpenWorkFile" | "owns">;

const DELIVERABLE_SUMMARY_CHARS = 500;
const EPISODE_SNIPPET_CHARS = 280;
export function extractEpisodeSnippet(text: string, query: string, offset = 0): string | undefined {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return undefined;
  const q = query.trim().toLowerCase();
  let at = offset > 0 && offset < text.length ? offset : -1;
  if (at < 0 && q) {
    at = text.toLowerCase().indexOf(q);
    if (at < 0) {
      for (const tok of q.split(/\s+/).filter((t) => t.length >= 2)) {
        const idx = text.toLowerCase().indexOf(tok);
        if (idx >= 0) {
          at = idx;
          break;
        }
      }
    }
  }
  const start = at > 40 ? at - 40 : 0;
  const raw = excerpt(text, start + EPISODE_SNIPPET_CHARS, start).replace(/\s+/g, " ").trim();
  if (!raw) return excerpt(clean, EPISODE_SNIPPET_CHARS);
  return (start > 0 ? "…" : "") + raw + (start + EPISODE_SNIPPET_CHARS < text.length ? "…" : "");
}

export type WorkEpisode = {
  kind: "work";
  workId: string;
  revision: number;
  roomId: string;
  objective: string;
  project?: Work["project"];
  current: boolean;
  snippet?: string;
  stages: {
    stepId: string;
    attemptId: string;
    at: string;
    superseded?: true;
    retryOf?: string;
    redoReason?: string;
    review?: { verdict: string; reason: string };
    handoff: { ref: string; hash: string }[];
    outputs: { ref: string; hash: string; kind: string; name: string; summary?: string }[];
    submittedAt?: string;
  }[];
};

export type NativeEpisode = {
  kind: "native_session";
  sessionId: string;
  epoch?: number;
  alias?: string;
  provider?: string;
  snippet?: string;
  phases: {
    phase: string;
    role: "input" | "output";
    time: string;
    summary: string;
    epoch?: number;
  }[];
};

export type EpisodeEntry = WorkEpisode | NativeEpisode;

export function deliverableSummary(
  publications: Publications | undefined,
  item: NonNullable<Work["attempts"][number]["items"]>[number],
  allowFileContent = true,
): string | undefined {
  if (item.file && !allowFileContent) return undefined;
  if (!publications || !publications.available(item)) return undefined;
  try {
    const bytes = publications.bytes(item);
    if (!bytes.length || bytes.includes(0) || !isUtf8(bytes)) return undefined;
    const raw = bytes.toString("utf8").trim();
    if (!raw) return undefined;
    return excerpt(raw, DELIVERABLE_SUMMARY_CHARS);
  } catch (err) {
    void err;
    return undefined;
  }
}

// Cancellation stops execution and current delivery. Historical discovery still
// requires the original reader binding, room history and per-attempt access.
export function maySearchWorkHistory(
  host: Host, actor: string, w: Work, access: WorkReadAuthority | undefined,
): access is WorkReadAuthority {
  const member = host.member(w.roomId, actor);
  return !!member && member.historyScope !== "none" && !!access?.canReadWork(actor, w);
}

export function collectEpisodeParents(
  host: Host,
  records: ReadonlyMap<string, Work>,
  ctx: Context | undefined,
  ep: EpisodeEntry,
): Set<string> {
  const parents = new Set<string>();
  if (ep.kind === "work") {
    const w = records.get(ep.workId);
    if (!w) return parents;
    if (w.roomRequest?.messageId) {
      const reqMsg = host.sourceMessage(w.roomRequest.messageId);
      if (reqMsg) {
        for (const p of host.messageOrigins(reqMsg)) parents.add(p);
      }
    }
    for (const st of ep.stages) {
      const att = w.attempts.find((a) => a.id === st.attemptId);
      if (!att) continue;
      for (const out of st.outputs) {
        const raw = att.items?.find((it) => it.ref === out.ref);
        for (const p of raw?.resources ?? []) parents.add(p);
      }
      for (const h of st.handoff) {
        const raw = att.inputs.find((inp) => inp.ref === h.ref);
        for (const p of raw?.resources ?? []) parents.add(p);
      }
      if (st.review) {
        for (const it of att.items ?? []) {
          for (const p of it.resources ?? []) parents.add(p);
        }
      }
      if (st.redoReason && st.retryOf) {
        const prev = w.attempts.find((a) => a.id === st.retryOf);
        for (const it of prev?.items ?? []) {
          for (const p of it.resources ?? []) parents.add(p);
        }
      }
    }
    return parents;
  }
  const session = host.bus.sessions.get(ep.sessionId);
  if (!session) return parents;
  const job = ctx?.jobs.get(session.id);
  const fallbackEpoch = job && job.state !== "unavailable" ? job.epoch : session.bindingEpoch ?? 1;
  for (const ph of ep.phases) {
    if (ph.role === "output") {
      const phEpoch = ph.epoch ?? ep.epoch ?? fallbackEpoch;
      for (const p of host.origins(session.id, phEpoch, ph.time)) parents.add(p);
    }
  }
  return parents;
}

export function reverifyLiveEpisode(
  host: Host,
  records: ReadonlyMap<string, Work>,
  ctx: Context | undefined,
  actor: string,
  ep: EpisodeEntry,
  filter: { roomId?: string; projectId?: string },
  workAccess?: WorkReadAuthority,
  publications?: Publications,
  origin?: TurnOrigin,
  reader?: ReaderConnection,
): { ep: EpisodeEntry; freshText?: string } | undefined {
  if (actor === "user") return { ep };
  const project = filter.projectId ? ctx?.activeProject(filter.projectId) : undefined;
  if (filter.projectId && !project) return undefined;
  if (ep.kind === "work") {
    const w = records.get(ep.workId);
    if (!w) return undefined;
    if (filter.roomId && w.roomId !== filter.roomId) return undefined;
    if (filter.projectId && w.project?.id && w.project.id !== filter.projectId) return undefined;
    if (project && !project.sources.includes(w.roomId)) return undefined;
    const auth = workAccess ?? host.service<WorkService>("work");
    if (!maySearchWorkHistory(host, actor, w, auth)) return undefined;
    const rev = revisionFor(w, ep.revision);
    const steps = rev && auth.readableSteps(actor, w, rev);
    if (!steps) return undefined;
    const nextStages: WorkEpisode["stages"] = [];
    for (const st of ep.stages) {
      const att = w.attempts.find((a) => a.id === st.attemptId);
      if (!att || !auth.canReadAttempt(actor, w, att)) continue;
      const nextOutputs = st.outputs.filter((o) => {
        const raw = att.items?.find((it) => it.ref === o.ref);
        return (
          !!raw &&
          auth.canReadOutputItem(actor, w, att, raw) &&
          (!publications || publications.available(raw)) &&
          host.allowedParents(actor, raw.resources ?? [], w.roomId)
        );
      });
      const nextHandoff = st.handoff.filter((h) => {
        const raw = att.inputs.find((inp) => inp.ref === h.ref);
        return (
          !!raw &&
          (!publications || publications.available(raw)) &&
          host.allowedParents(actor, raw.resources ?? [], w.roomId)
        );
      });
      const fbParents = [...new Set(att.items?.flatMap((it) => it.resources ?? []) ?? [])];
      const canReadReview = host.allowedParents(actor, fbParents, w.roomId);
      const prevAtt = st.retryOf ? w.attempts.find((a) => a.id === st.retryOf) : undefined;
      const redoParents = [...new Set(prevAtt?.items?.flatMap((it) => it.resources ?? []) ?? [])];
      const canReadRedo = Boolean(prevAtt) && host.allowedParents(actor, redoParents, w.roomId);
      const { review: _dropReview, retryOf: _dropRetry, redoReason: _dropRedo, ...baseStage } = st;
      nextStages.push({
        ...baseStage,
        ...(st.retryOf && canReadRedo ? { retryOf: st.retryOf } : {}),
        ...(st.redoReason && canReadRedo ? { redoReason: st.redoReason } : {}),
        ...(st.review && canReadReview ? { review: st.review } : {}),
        handoff: nextHandoff,
        outputs: nextOutputs.map((output) => {
          const raw = att.items?.find((it) => it.ref === output.ref);
          const allowFileContent = !!raw && (!raw.file || auth.owns(actor, w) ||
            (canSearchAttachmentContent(host, actor, origin, reader) && auth.canOpenWorkFile(actor, w, att, raw)));
          return raw?.file && !allowFileContent ? { ...output, summary: undefined } : output;
        }),
      });
    }
    if (ep.stages.length > 0 && nextStages.length === 0) return undefined;
    return {
      ep: { ...ep, stages: nextStages },
      freshText: workSearchText(w.workId, ep.objective, steps, nextStages),
    };
  }
  const session = host.bus.sessions.get(ep.sessionId);
  if (!session || session.archivedAt || !session.communicationEnabled || ep.sessionId !== actor) return undefined;
  if (filter.roomId) {
    const member = host.member(filter.roomId, session.id);
    if (!member || member.historyScope === "none") return undefined;
  }
  if (project && !project.sources.includes(session.id)) return undefined;
  const liveEpoch = session.bindingEpoch ?? 1;
  if (ep.epoch === undefined || ep.epoch !== liveEpoch) return undefined;
  const nextPhases = ep.phases.filter((ph) => {
    const phEpoch = ph.epoch ?? ep.epoch;
    if (phEpoch === undefined || phEpoch !== liveEpoch) return false;
    return ph.role !== "output" || host.allowedParents(actor, host.origins(session.id, phEpoch, ph.time));
  });
  if (nextPhases.length === 0) return undefined;
  return {
    ep: { ...ep, phases: nextPhases },
    ...(nextPhases.length !== ep.phases.length
      ? { freshText: [ep.alias, ep.sessionId, ...nextPhases.flatMap((ph) => [ph.phase, ph.summary])].filter(Boolean).join("\n") }
      : {}),
  };
}

// This is the only text ranked and excerpted for a work revision. Both initial
// selection and post-await projection supply the same authorized fields.
export function workSearchText(
  workId: string,
  objective: string,
  steps: readonly { title: string }[],
  stages: WorkEpisode["stages"],
) {
  const parts = [workId, objective, ...steps.map((s) => s.title)];
  // dag-ui: Index active/current stages ahead of superseded attempts and omit stale superseded
  // draft output bodies when a newer active attempt exists on the same step, preventing v1 defective
  // drafts from outranking authoritative v2 deliveries while keeping redo/review reasons auditable.
  const activeSteps = new Set(stages.filter((s) => !s.superseded).map((s) => s.stepId));
  const orderedStages = [
    ...stages.filter((s) => !s.superseded),
    ...stages.filter((s) => s.superseded),
  ];
  for (const stage of orderedStages) {
    parts.push(stage.stepId, stage.attemptId);
    if (stage.redoReason) parts.push(stage.redoReason);
    if (stage.review) parts.push(stage.review.verdict, stage.review.reason);
    const suppressStaleOutputSummary = Boolean(stage.superseded && activeSteps.has(stage.stepId));
    for (const item of stage.outputs) {
      parts.push(item.name, item.hash);
      if (item.summary && !suppressStaleOutputSummary) parts.push(item.summary);
    }
  }
  return parts.join("\n");
}
