import { HISTORY_PAGE_WIRE_BUDGET_BYTES, PLACEHOLDER_CURSOR } from "./history-contract.js";
import type { ReaderConnection } from "../identity.js";
import { hasNativeText } from "@keelbay/core/node";
import { fingerprint } from "./catalog.js";
import { type Context } from "./context.js";
import { type Host, requireThat } from "./host.js";
import { attemptsForRevision, type Work } from "./model.js";
import { hashOf, type Publications } from "./publications.js";
import { isPromiseLike, rankVisibleMaybeAsync, thenMap, type SearchDocument } from "./retrieval.js";
import { canSearchAttachmentContent } from "./context-tools.js";
import type { TurnOrigin } from "./host.js";
import { searchProgress } from "./search-progress.js";
import { localChannels } from "./semantic.js";
import { excerpt } from "./source-text.js";
import type { WorkService } from "./work.js";
import {
  collectEpisodeParents,
  extractEpisodeSnippet,
  type WorkReadAuthority,
  type EpisodeEntry,
  type NativeEpisode,
  type WorkEpisode,
  workSearchText,
  maySearchWorkHistory,
  reverifyLiveEpisode,
  deliverableSummary,
} from "./episode-projection.js";

const NATIVE_PHASE_CHARS = 300;
const MAX_NATIVE_PHASES_PER_SESSION = 200;

function fitEpisodesToWireBudget<T extends EpisodeEntry>(
  episodes: T[],
  baseEnvelope: Record<string, unknown>,
): { episodes: T[]; truncatedByBudget: boolean; droppedCount: number } {
  const out = [...episodes];
  let truncated = false;
  let droppedCount = 0;
  const sizeOf = (list: T[], flag: boolean) =>
    Buffer.byteLength(
      JSON.stringify({
        ...baseEnvelope,
        nextCursor: PLACEHOLDER_CURSOR,
        episodes: list,
        ...(flag ? { truncatedByBudget: true } : {}),
      }),
      "utf8",
    );
  while (out.length > 1 && sizeOf(out, truncated) > HISTORY_PAGE_WIRE_BUDGET_BYTES) {
    out.pop();
    droppedCount++;
    truncated = true;
  }
  if (out.length === 1 && sizeOf(out, truncated) > HISTORY_PAGE_WIRE_BUDGET_BYTES) {
    const first = { ...out[0]! };
    if (first.kind === "native_session" && first.phases.length > 1) {
      let phases = [...first.phases];
      while (phases.length > 1 && sizeOf([{ ...first, phases } as T], true) > HISTORY_PAGE_WIRE_BUDGET_BYTES) {
        phases.shift();
        truncated = true;
      }
      out[0] = { ...first, phases } as T;
    } else if (first.kind === "work" && first.stages.length > 1) {
      let stages = [...first.stages];
      while (stages.length > 1 && sizeOf([{ ...first, stages } as T], true) > HISTORY_PAGE_WIRE_BUDGET_BYTES) {
        stages.pop();
        truncated = true;
      }
      out[0] = { ...first, stages } as T;
    }
  }
  return { episodes: out, truncatedByBudget: truncated, droppedCount };
}

export type PreparedEpisodesResult = {
  response: {
    engine: string;
    incomplete: boolean;
    semantic?: unknown;
    episodes: EpisodeEntry[];
    nextCursor: string | null;
    truncatedByBudget?: true;
  };
  meta: {
    policy: string;
    priorKeys: string[];
    entryKeys: string[];
    cursorFromPrefix: (policy: string, priorKeys: unknown[], more: boolean) => string | null;
    hasMore: boolean;
    truncatedByBudget: boolean;
    wasAsync: boolean;
    engine: string;
    rankingIncomplete: boolean;
    semantic?: unknown;
  };
};

export function searchEpisodesPrepared(
  host: Host,
  records: ReadonlyMap<string, Work>,
  publications: Publications | undefined,
  actor: string,
  input: {
    query: string;
    roomId?: string;
    projectId?: string;
    workId?: string;
    limit?: number;
    ranked?: boolean;
    cursor?: string;
  },
  recheck?: () => void,
  workAccess?: WorkReadAuthority,
  origin?: TurnOrigin,
  reader?: ReaderConnection,
): PreparedEpisodesResult | Promise<PreparedEpisodesResult> {
  recheck?.();
  const isOwner = actor === "user";
  const resolvedAuth = workAccess ?? host.service<WorkService>("work");
  if (!resolvedAuth) throw new Error("module_unavailable");
  const auth = resolvedAuth;
  const ctx = host.service<Context>("context");
  const project = input.projectId ? ctx?.activeProject(input.projectId) : undefined;
  requireThat(!input.projectId || project, "project_unavailable", 404);
  if (input.roomId && !isOwner) {
    const member = host.member(input.roomId, actor);
    requireThat(member && member.historyScope !== "none", "unavailable", 404);
  }
  const limit = input.limit ?? 30;
  const effectiveRanked = input.ranked !== false;
  const channels = effectiveRanked ? localChannels(host) : undefined;
  const progress = searchProgress<string>(input.cursor, (k) => k);
  const epochBefore = host.store.provenance.epoch;
  const policy = fingerprint([
    actor,
    isOwner,
    epochBefore,
    input.roomId,
    input.projectId,
    project?.sources,
    input.workId,
    input.query,
    effectiveRanked,
    effectiveRanked && channels?.revision,
  ]);

  function* documents(): Generator<SearchDocument<EpisodeEntry>> {
    const sortedWorks = [...records.values()].sort(
      (a, b) => (b.log[0]?.at ?? "").localeCompare(a.log[0]?.at ?? "") || b.workId.localeCompare(a.workId),
    );
    for (const w of sortedWorks) {
      if ((input.workId && input.workId !== w.workId) || (input.roomId && input.roomId !== w.roomId)) continue;
      if (project && !project.sources.includes(w.roomId)) continue;
      if (!isOwner && !maySearchWorkHistory(host, actor, w, auth)) continue;
      // v1.1.1-check: Iterate current revision first, then historical revisions newest-first in literal mode.
      for (const revision of [w, ...[...w.history].reverse()]) {
        // Align with work-results.ts: include unpinned works in project rooms; exclude works pinned to another project.
        if (project && revision.project && revision.project.id !== project.id) continue;
        const steps = isOwner ? revision.steps : auth?.readableSteps(actor, w, revision);
        if (!steps) continue;
        const attempts = attemptsForRevision(w, revision);
        const currentByStep = new Map(revision.steps.map((s) => [s.id, s.current]));
        const isCurrentRev = w.revision === revision.revision;
        const stages: WorkEpisode["stages"] = [];
        for (const a of attempts) {
          if (!isOwner && (!auth || !auth.canReadAttempt(actor, w, a))) continue;
          const stepCurrent = currentByStep.get(a.stepId);
          const isSuperseded =
            !isCurrentRev ||
            (Boolean(stepCurrent) && stepCurrent !== a.id) ||
            a.review?.verdict === "reject";
          const outputs: WorkEpisode["stages"][number]["outputs"] = [];
          for (const item of a.items ?? []) {
            if (!isOwner && (!auth || !auth.canReadOutputItem(actor, w, a, item))) continue;
            if (!isOwner && ((publications && !publications.available(item)) || !host.allowedParents(actor, item.resources ?? [], w.roomId))) continue;
            const hash = hashOf(item);
            const summaryAllowed = isOwner || auth.owns(actor, w) ||
              (canSearchAttachmentContent(host, actor, origin, reader) && auth.canOpenWorkFile(actor, w, a, item));
            const summary = deliverableSummary(publications, item, summaryAllowed);
            outputs.push({
              ref: item.ref,
              hash,
              kind: item.kind ?? "text",
              name: item.name,
              ...(summary ? { summary } : {}),
            });
          }
          const fbParents = [...new Set(a.items?.flatMap((item) => item.resources ?? []) ?? [])];
          const canReadReview = isOwner || host.allowedParents(actor, fbParents, w.roomId);
          const prevAttempt = a.redo ? w.attempts.find((prev) => prev.id === a.redo!.retryOf) : undefined;
          const redoParents = [...new Set(prevAttempt?.items?.flatMap((item) => item.resources ?? []) ?? [])];
          const canReadRedo = isOwner || (Boolean(prevAttempt) && host.allowedParents(actor, redoParents, w.roomId));
          const visibleInputs = a.inputs.filter((i) => {
            if (isOwner) return true;
            if (publications && !publications.available(i)) return false;
            return host.allowedParents(actor, i.resources ?? [], w.roomId);
          });
          stages.push({
            stepId: a.stepId,
            attemptId: a.id,
            at: a.createdAt,
            ...(isSuperseded ? { superseded: true as const } : {}),
            ...(a.redo && canReadRedo ? { retryOf: a.redo.retryOf, redoReason: a.redo.reason } : {}),
            ...(a.review && canReadReview ? { review: { verdict: a.review.verdict, reason: a.review.reason } } : {}),
            handoff: visibleInputs.map((i) => ({ ref: i.ref, hash: hashOf(i) })),
            outputs,
            submittedAt: a.submittedAt,
          });
        }
        yield {
          key: "work:" + w.workId + "/" + revision.revision,
          title: revision.objective,
          text: workSearchText(w.workId, revision.objective, steps, stages),
          weight: isCurrentRev ? 1.0 : 0.35,
          value: {
            kind: "work",
            workId: w.workId,
            revision: revision.revision,
            roomId: w.roomId,
            objective: revision.objective,
            project: revision.project,
            current: isCurrentRev,
            stages,
          },
        };
      }
    }

    // Native session phases (strictly scoped to authorized sessions; excluded when filtering by workId).
    if (!input.workId) {
      const candidateSessions = (
        isOwner
          ? [...host.bus.sessions.values()].filter((s) => !s.archivedAt && s.provider !== "reader")
          : [host.bus.sessions.get(actor)].filter((s): s is NonNullable<typeof s> => !!s && !s.archivedAt)
      ).sort((a, b) => a.id.localeCompare(b.id));
      for (const session of candidateSessions) {
        if (input.roomId && !host.member(input.roomId, session.id)) continue;
        if (project && !project.sources.includes(session.id)) continue;
        const epoch = session.bindingEpoch ?? 1;
        const checkpoint = host.bus.nativeCheckpoints.get(session.id);
        const phases: NativeEpisode["phases"] = [];
        const parts: string[] = [session.displayName, session.alias, session.id];
        const seenPhaseKeys = new Set<string>();
        // Real-time priority: collect newest live in-memory native events FIRST so >200 historical
        // turns in `history_documents` can NEVER crowd out the newest live session turns!
        for (let i = host.bus.nativeEvents.length - 1; i >= 0; i--) {
          if (phases.length >= MAX_NATIVE_PHASES_PER_SESSION) break;
          const ev = host.bus.nativeEvents[i]!;
          if (
            ev.sessionId !== session.id ||
            !hasNativeText(ev) ||
            (ev.bindingEpoch ?? 1) !== epoch ||
            (checkpoint?.version && checkpoint.version !== ev.sourceVersion)
          ) {
            continue;
          }
          if (ev.kind !== "input" && ev.kind !== "output") continue;
          if (!isOwner && ev.kind === "output") {
            const origins = host.origins(session.id, epoch, ev.nativeTime);
            if (!host.allowedParents(actor, origins)) continue;
          }
          const summary = excerpt(ev.text.trim(), NATIVE_PHASE_CHARS);
          if (!summary) continue;
          const dedupKey = `${ev.kind}|${ev.nativeTime}|${summary.slice(0, 64)}`;
          if (seenPhaseKeys.has(dedupKey)) continue;
          seenPhaseKeys.add(dedupKey);
          const phase = ev.phase ?? (ev.kind === "input" ? "user_turn" : "assistant_turn");
          parts.push(phase, summary);
          phases.push({ phase, role: ev.kind, time: ev.nativeTime, summary, epoch });
        }
        // Backfill remaining slots from durable `history_documents` ONLY when a live history job matches current epoch.
        const job = ctx?.jobs.get(session.id);
        if (job && job.state !== "unavailable" && job.epoch === epoch && phases.length < MAX_NATIVE_PHASES_PER_SESSION) {
          for (const row of host.store.history.candidates(session.id, "", undefined, undefined)) {
            if (phases.length >= MAX_NATIVE_PHASES_PER_SESSION) break;
            if (row.kind !== "input" && row.kind !== "output") continue;
            if (!isOwner && row.kind === "output") {
              const origins = host.origins(session.id, job.epoch, row.time);
              if (!host.allowedParents(actor, origins)) continue;
            }
            const summary = excerpt(row.text.trim(), NATIVE_PHASE_CHARS);
            if (!summary) continue;
            const dedupKey = `${row.kind}|${row.time}|${summary.slice(0, 64)}`;
            if (seenPhaseKeys.has(dedupKey)) continue;
            seenPhaseKeys.add(dedupKey);
            const phase = row.phase ?? (row.kind === "input" ? "user_turn" : "assistant_turn");
            parts.push(phase, summary);
            phases.push({ phase, role: row.kind, time: row.time, summary, epoch: job.epoch });
          }
        }
        if (!phases.length) continue;
        phases.sort((a, b) => a.time.localeCompare(b.time));
        yield {
          key: "native:" + session.id + "@" + epoch,
          title: session.displayName,
          text: parts.join("\n"),
          value: {
            kind: "native_session",
            sessionId: session.id,
            epoch,
            alias: session.alias,
            provider: session.provider,
            phases,
          },
        };
      }
    }
  }

  const allDocs = [...documents()];
  const docTextByKey = new Map(allDocs.map((d) => [d.key, d.text]));

  const paginate = (
    items: { key: string; entry: EpisodeEntry }[],
    engine: string,
    rankingIncomplete: boolean,
    semantic: unknown,
    wasAsync: boolean,
  ): PreparedEpisodesResult => {
    recheck?.();
    const priorKeys: string[] = [];
    const entryKeys: string[] = [];
    const pageEntries: EpisodeEntry[] = [];
    let hasMore = false;
    for (const item of items) {
      if (!progress.take(item.key)) {
        priorKeys.push(item.key);
        continue;
      }
      if (pageEntries.length >= limit) {
        hasMore = true;
        break;
      }
      entryKeys.push(item.key);
      pageEntries.push(item.entry);
    }
    const base = {
      engine,
      incomplete: rankingIncomplete || hasMore,
      ...(semantic ? { semantic } : {}),
    };
    const fitted = fitEpisodesToWireBudget(pageEntries, base);
    const finalKeys = entryKeys.slice(0, fitted.episodes.length);
    if (fitted.droppedCount > 0) hasMore = true;
    const prefix = [...priorKeys, ...finalKeys];
    let nextCursor: string | null;
    if (prefix.length === 0) {
      progress.verifyPrefix(policy);
      nextCursor = null;
    } else {
      nextCursor = progress.cursorFromPrefix(policy, prefix, hasMore);
    }
    return {
      response: {
        ...base,
        incomplete: rankingIncomplete || hasMore || fitted.truncatedByBudget,
        episodes: fitted.episodes,
        nextCursor,
        ...(fitted.truncatedByBudget ? { truncatedByBudget: true as const } : {}),
      },
      meta: {
        policy,
        priorKeys,
        entryKeys: finalKeys,
        cursorFromPrefix: progress.cursorFromPrefix,
        hasMore,
        truncatedByBudget: fitted.truncatedByBudget,
        wasAsync,
        engine,
        rankingIncomplete,
        semantic,
      },
    };
  };

  if (!effectiveRanked) {
    const qLower = input.query.trim().toLowerCase();
    const matched = allDocs
      .filter((doc) => !qLower || (doc.title ?? "").toLowerCase().includes(qLower) || doc.text.toLowerCase().includes(qLower))
      .map((d) => {
        const snippet = extractEpisodeSnippet(d.text, input.query);
        return { key: d.key, entry: snippet ? { ...d.value, snippet } : d.value };
      });
    return paginate(matched, "literal", false, undefined, false);
  }

  const rankOrP = rankVisibleMaybeAsync(allDocs, input.query, channels, {
    index: host.retrievalIndex(),
  });
  const wasAsync = isPromiseLike(rankOrP);
  return thenMap(rankOrP, ({ hits, incomplete, engine, semantic }) => {
    recheck?.();
    if (wasAsync && !isOwner) {
      requireThat(!input.cursor || host.store.provenance.epoch === epochBefore, "stale_cursor");
    }
    const items: { key: string; entry: EpisodeEntry }[] = [];
    for (const h of hits) {
      let ep: EpisodeEntry = h.value;
      let freshText: string | undefined;
      if (wasAsync && !isOwner) {
        const checked = reverifyLiveEpisode(host, records, ctx, actor, ep, input, auth, publications, origin, reader);
        if (!checked) continue;
        ep = checked.ep;
        freshText = checked.freshText;
      }
      const safeText = freshText ?? docTextByKey.get(h.key) ?? "";
      const snippet = extractEpisodeSnippet(safeText, input.query, freshText === undefined ? h.offset : undefined);
      items.push({ key: h.key, entry: snippet ? { ...ep, snippet } : ep });
    }
    return paginate(items, engine, incomplete, semantic, wasAsync);
  });
}

export function searchEpisodes(
  host: Host,
  records: ReadonlyMap<string, Work>,
  publications: Publications | undefined,
  actor: string,
  input: {
    query: string;
    roomId?: string;
    projectId?: string;
    workId?: string;
    limit?: number;
    ranked?: boolean;
    cursor?: string;
  },
  recheck?: () => void,
  workAccess?: WorkReadAuthority,
  origin?: TurnOrigin,
  reader?: ReaderConnection,
) {
  return thenMap(searchEpisodesPrepared(host, records, publications, actor, input, recheck, workAccess, origin, reader), (p) => {
    if (actor !== "user" && p.response.episodes.length > 0) {
      const ctx = host.service<Context>("context");
      const parents = new Set<string>();
      for (const ep of p.response.episodes) {
        for (const parent of collectEpisodeParents(host, records, ctx, ep)) parents.add(parent);
      }
      if (parents.size > 0) host.inherit(actor, parents, "work_episodes");
    }
    return p.response;
  });
}
