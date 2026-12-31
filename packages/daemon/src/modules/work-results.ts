import { createHash } from "node:crypto";
import { identifierTerms, identifierIndex } from "./source-text.js";
import { z } from "zod";
import { fingerprint } from "./catalog.js";
import type { Context } from "./context.js";
import { type Host, id, requireThat } from "./host.js";
import { active, revisionFor, type Rules, type Work } from "./model.js";
import { localChannels } from "./semantic.js";
import { isNaturalLanguageQuery, thenMap } from "./retrieval.js";
import { originalScan, rankOriginals, scanCounts } from "./original-search.js";
import { digest, hashOf, originalSize, type Publications } from "./publications.js";
import { finalizeRankedWindow, parseRankedWindowCursor, searchProgress } from "./search-progress.js";
import type { DerivedDelivery } from "./work-delivery.js";
import { ROOM_PAGE_SIZE, type WorkReleases } from "./work-releases.js";

const query = z.strictObject({
  collection: z.enum(["shared", "accepted", "delivered", "deliverables"]).default("shared"),
  field: z.enum(["metadata", "content"]).default("metadata"),
  projectId: id.optional(),
  roomId: id.optional(),
  workId: id.optional(),
  query: z.string().trim().max(512).optional(),
  ranked: z.boolean().optional().describe("Rank each authorized content window, including UTF-8 patch or report text. Follow nextCursor even on empty windows."),
  substring: z.boolean().optional(),
  status: z.enum(["current", "supported", "unavailable", "withdrawn"]).optional(),
  limit: z.int().min(1).max(ROOM_PAGE_SIZE).optional(),
  beforeReleaseId: id.optional(),
  cursor: id.optional(),
});

export const resultWatch = z.strictObject({
  projectId: id.optional(),
  items: z.array(z.strictObject({ workId: id, releaseId: id.optional(), deliveryId: id.optional() })),
});

type Adoption = { id: string; at: string; attemptIds: string[] };
function releaseStamp(card: { releaseId: string; status: string; availableReaders: string[] }) {
  return digest([card.releaseId, card.status, card.availableReaders]);
}

export type PreparedResultsMeta = {
  policy: string;
  cursorPartsLength: number;
  more: boolean;
  nextCursor: string | null;
  cursorFromPrefix?: (policy: string, priorKeys: unknown[], more: boolean) => string | null;
  slotKeys?: string[];
  resultSlotEndIndex?: number[];
  rankedWindow?: {
    windowStart: number;
    windowEnd: number;
    windowHash: string;
    windowEndDigest: string;
    hasMoreSlots: boolean;
    resultRankIndex: number[];
    rankedContinuation?: { slotOffset: number; rankIndex: number; windowStart: number; windowHash: string };
  };
};

/** Recompute an exact prefix-aligned continuation cursor for `keelbay_work_results` after trimming. */
export function computeResultsContinuation(
  meta: PreparedResultsMeta,
  keptCount: number,
  totalBeforeTrim: number,
  survivingIndices?: number[],
): { nextCursor: string | null; more: boolean } {
  const trimmed = keptCount < totalBeforeTrim;
  const hasMore = meta.more || trimmed;
  if (!hasMore) return { nextCursor: null, more: false };

  if (meta.rankedWindow) {
    const rw = meta.rankedWindow;
    if (trimmed) {
      if (keptCount <= 0) return { nextCursor: null, more: true };
      const nextOrigIdx = survivingIndices ? survivingIndices[keptCount] : keptCount;
      const prevOrigIdx = survivingIndices ? survivingIndices[keptCount - 1]! : keptCount - 1;
      const nextRankIdx =
        nextOrigIdx !== undefined && rw.resultRankIndex[nextOrigIdx] !== undefined
          ? rw.resultRankIndex[nextOrigIdx]!
          : (rw.resultRankIndex[prevOrigIdx] ?? 0) + 1;
      if (rw.windowEnd <= 0 || nextRankIdx <= 0) return { nextCursor: null, more: true };
      return {
        nextCursor: `${fingerprint([meta.policy, "ranked_window"])}.${rw.windowEnd}.${nextRankIdx}.${rw.windowStart}.${rw.windowHash}`,
        more: true,
      };
    }
    if (rw.rankedContinuation) {
      const rc = rw.rankedContinuation;
      return {
        nextCursor: `${fingerprint([meta.policy, "ranked_window"])}.${rc.slotOffset}.${rc.rankIndex}.${rc.windowStart}.${rc.windowHash}`,
        more: true,
      };
    }
    if (meta.cursorPartsLength === 5) {
      return {
        nextCursor:
          rw.windowEnd > 0
            ? `${fingerprint([meta.policy, "ranked_window"])}.${rw.windowEnd}.0.0.${rw.windowEndDigest}`
            : null,
        more: true,
      };
    }
    return {
      nextCursor: meta.nextCursor && !meta.nextCursor.endsWith(".0") ? meta.nextCursor : null,
      more: true,
    };
  }

  if (meta.slotKeys && meta.resultSlotEndIndex && meta.cursorFromPrefix) {
    if (trimmed) {
      if (keptCount <= 0) return { nextCursor: null, more: true };
      const lastOrigIdx = survivingIndices ? survivingIndices[keptCount - 1]! : keptCount - 1;
      const endSlot = meta.resultSlotEndIndex[lastOrigIdx];
      if (!endSlot || endSlot <= 0) return { nextCursor: null, more: true };
      return {
        nextCursor: meta.cursorFromPrefix(meta.policy, meta.slotKeys.slice(0, endSlot), true),
        more: true,
      };
    }
    if (meta.slotKeys.length === 0) return { nextCursor: null, more: true };
    return {
      nextCursor: meta.nextCursor && !meta.nextCursor.endsWith(".0") ? meta.nextCursor : null,
      more: true,
    };
  }

  return {
    nextCursor: meta.nextCursor && !meta.nextCursor.endsWith(".0") ? meta.nextCursor : null,
    more: true,
  };
}

// Owner-only projections. A release follows a grant and its audience. An
// accepted result follows the live decision in the production room instead.
// A delivered result follows the authoritative current-revision delivery state.
export class WorkResults {
  constructor(
    private readonly host: Host,
    private readonly works: ReadonlyMap<string, Work>,
    private readonly releases: WorkReleases,
    private readonly publications: Publications,
    private readonly adopted: (w: Work) => Adoption | undefined,
    private readonly choices: NonNullable<Rules["choices"]>,
    private readonly derivedDelivery?: (w: Work) => DerivedDelivery | undefined,
  ) {}

  private project(projectId?: string) {
    if (projectId) return this.host.service<Context>("context")?.activeProject(projectId);
  }

  // Refresh only the decision, delivery or grant behind visible material. Never
  // reopen files or manufacture read evidence on a snapshot refresh.
  stamps({ projectId, items }: z.output<typeof resultWatch>) {
    const project = this.project(projectId);
    if (projectId && !project) return [];
    const rooms = project && new Set(project.sources);
    return items.map(({ workId, releaseId, deliveryId }) => {
      const w = this.works.get(workId);
      if (!w || (project && w.project && w.project.id !== project.id)) return null;
      if (releaseId) {
        const card = this.releases.catalogEntry(releaseId)?.card;
        return card?.workId === workId && (!rooms || rooms.has(w.roomId) || rooms.has(card.roomId))
          ? releaseStamp(card)
          : null;
      }
      if (deliveryId) {
        if (rooms && !rooms.has(w.roomId)) return null;
        if (w.control === "active") {
          const d = this.derivedDelivery?.(w);
          if (d?.state === "delivered" && d.deliveryId === deliveryId) return d.deliveryId;
        }
        return this.adopted(w)?.id ?? null;
      }
      return !rooms || rooms.has(w.roomId) ? this.adopted(w)?.id ?? null : null;
    });
  }

  private *outputs(w: Work, decision: Adoption) {
    for (const step of w.steps) {
      const attempt = active(w, step);
      if (!attempt || !decision.attemptIds.includes(attempt.id)) continue;
      for (const original of attempt.items ?? []) yield { original, attemptId: attempt.id, stepId: step.id };
    }
  }

  requireAccepted(w: Work, acceptanceId: string, attemptId: string, ref: string) {
    const decision = this.adopted(w);
    requireThat(decision?.id === acceptanceId, "acceptance_unavailable", 404);
    for (const output of this.outputs(w, decision))
      if (output.attemptId === attemptId && output.original.ref === ref) return;
    requireThat(false, "unavailable", 404);
  }

  private *accepted(rooms?: Set<string>, roomId?: string, workId?: string) {
    for (const id of this.host.store.acceptances.candidates()) {
      if (workId && id !== workId) continue;
      const w = this.works.get(id);
      if (!w) continue;
      if (roomId && w.roomId !== roomId) continue;
      if (rooms && !rooms.has(w.roomId)) continue;
      const decision = this.adopted(w);
      if (!decision) continue;
      for (const { original, attemptId, stepId } of this.outputs(w, decision)) {
        yield {
          original,
          itemName: original.name,
          card: {
            workId: w.workId,
            workRevision: w.revision,
            objective: w.objective,
            roomId: w.roomId,
            sourceRoomId: w.roomId,
            createdAt: decision.at,
            acceptanceId: decision.id,
            status: "accepted" as const,
            attemptId,
            stepId,
            ref: original.ref,
            hash: hashOf(original),
            kind: original.kind ?? "text",
            name: original.file?.name ?? original.name,
            fileBytes: original.file?.byteSize,
          },
        };
      }
    }
  }

  private *delivered(rooms?: Set<string>, roomId?: string, workId?: string) {
    const works = [...this.works.values()].sort(
      (a, b) => (b.log[0]?.at ?? "").localeCompare(a.log[0]?.at ?? "") || b.workId.localeCompare(a.workId),
    );
    for (const w of works) {
      if (workId && w.workId !== workId) continue;
      if (roomId && w.roomId !== roomId) continue;
      if (rooms && !rooms.has(w.roomId)) continue;
      if (w.control !== "active" || this.adopted(w)) continue;
      const d = this.derivedDelivery?.(w);
      if (!d || d.state !== "delivered" || !d.deliveryId) continue;
      for (const step of w.steps) {
        const attempt = active(w, step);
        if (!attempt?.items?.length) continue;
        const createdAt = attempt.submittedAt ?? w.log.at(-1)?.at ?? "";
        for (const original of attempt.items) {
          yield {
            original,
            itemName: original.name,
            card: {
              workId: w.workId,
              workRevision: w.revision,
              objective: w.objective,
              roomId: w.roomId,
              sourceRoomId: w.roomId,
              createdAt,
              deliveryId: d.deliveryId,
              status: "delivered" as const,
              attemptId: attempt.id,
              stepId: step.id,
              ref: original.ref,
              hash: hashOf(original),
              kind: original.kind ?? "text",
              name: original.file?.name ?? original.name,
              fileBytes: original.file?.byteSize,
            },
          };
        }
      }
    }
  }

  private *deliverables(rooms?: Set<string>, roomId?: string, workId?: string) {
    const acceptedWorkIds = new Set<string>();
    for (const entry of this.accepted(rooms, roomId, workId)) {
      acceptedWorkIds.add(entry.card.workId);
      yield entry;
    }
    for (const entry of this.delivered(rooms, roomId, workId)) {
      if (acceptedWorkIds.has(entry.card.workId)) continue;
      yield entry;
    }
  }

  private buildRow(
    original: NonNullable<ReturnType<WorkReleases["catalogEntry"]>>["original"] | undefined,
    card: any,
    stamp: string,
    passage?: Record<string, unknown>,
  ) {
    // Only expose metadata on owner-readable originals. Historical releases
    // must use the review from the published revision, never a newer one.
    const work = original && this.works.get(card.workId);
    const revision = work ? revisionFor(work, card.workRevision) : undefined;
    const choice =
      work && original && revision && this.choices(revision === work ? work : { ...work, ...revision })?.[original.ref];
    return {
      ...(choice ? { candidateChoice: choice } : {}),
      ...card,
      stamp,
      ...passage,
      ...(original
        ? {
            originalBytes: originalSize(original),
            mime: original.file?.mime,
            fileVersion: original.file?.version,
            stepId: original.manifest?.producer?.stepId ?? ("stepId" in card ? card.stepId : undefined),
          }
        : {}),
    };
  }

  /**
   * Authoritative live validity check for a previously collected result row.
   * Used right after async ranking resolves AND after sibling async branches merge in unified_search.
   */
  verifyLiveRow(
    row: Record<string, any>,
    filter: {
      collection: "shared" | "accepted" | "delivered" | "deliverables";
      projectId?: string;
      roomId?: string;
      workId?: string;
      status?: string;
    },
  ): boolean {
    const project = filter.projectId ? this.project(filter.projectId) : undefined;
    if (filter.projectId && !project) return false;
    const rooms = project ? new Set(project.sources) : undefined;
    const w = typeof row.workId === "string" ? this.works.get(row.workId) : undefined;
    if (!w) return false;
    if (filter.workId && w.workId !== filter.workId) return false;
    if (project && w.project && w.project.id !== project.id) return false;

    if (row.releaseId) {
      if (filter.collection !== "shared") return false;
      const live = this.releases.catalogEntry(row.releaseId);
      if (!live) return false;
      const { card, original } = live;
      if (card.workId !== row.workId || card.workRevision !== row.workRevision) return false;
      if (filter.roomId && card.roomId !== filter.roomId && w.roomId !== filter.roomId) return false;
      if (rooms && !rooms.has(w.roomId) && !rooms.has(card.roomId)) return false;
      if (filter.status && card.status !== filter.status) return false;
      if (releaseStamp(card) !== row.stamp) return false;
      if (row.hash && (!original || hashOf(original) !== row.hash || !this.publications.available(original))) {
        return false;
      }
      return true;
    }

    if (filter.roomId && w.roomId !== filter.roomId) return false;
    if (rooms && !rooms.has(w.roomId)) return false;

    if (row.acceptanceId) {
      if (filter.collection !== "accepted" && filter.collection !== "deliverables") return false;
      if (w.revision !== row.workRevision) return false;
      const decision = this.adopted(w);
      if (!decision || decision.id !== row.acceptanceId) return false;
      const step = w.steps.find((s) => s.current === row.attemptId);
      const attempt = step ? active(w, step) : undefined;
      if (!attempt || !decision.attemptIds.includes(attempt.id)) return false;
      const item = attempt.items?.find((i) => i.ref === row.ref);
      if (!item || (row.hash && hashOf(item) !== row.hash) || !this.publications.available(item)) return false;
      return true;
    }

    if (row.deliveryId) {
      if (filter.collection !== "delivered" && filter.collection !== "deliverables") return false;
      if (w.control !== "active" || w.revision !== row.workRevision) return false;
      if (this.adopted(w)) return false;
      const d = this.derivedDelivery?.(w);
      if (!d || d.state !== "delivered" || d.deliveryId !== row.deliveryId) return false;
      const step = w.steps.find((s) => s.current === row.attemptId);
      const attempt = step ? active(w, step) : undefined;
      if (!attempt) return false;
      const item = attempt.items?.find((i) => i.ref === row.ref);
      if (!item || (row.hash && hashOf(item) !== row.hash) || !this.publications.available(item)) return false;
      return true;
    }

    return false;
  }

  private listPrepared(input: z.output<typeof query>, opts: { recheck?: () => void } = {}) {
    const {
      collection,
      projectId,
      roomId,
      workId,
      field,
      query: term = "",
      status,
      limit,
      beforeReleaseId,
      cursor,
      substring,
    } = input;
    const project = this.project(projectId);
    requireThat(!projectId || project, "project_unavailable", 404);
    const rooms = project && new Set(project.sources);
    const isShared = collection === "shared";
    const content = field === "content";
    const releasePage = isShared && !content;
    const pageLimit = limit ?? ROOM_PAGE_SIZE;
    requireThat(releasePage ? !cursor : !beforeReleaseId, "invalid_cursor", 422);
    requireThat(isShared || !status, "invalid_status", 422);
    requireThat(content || !substring, "invalid_field", 422);
    const scan = content ? originalScan(term, substring) : undefined;
    requireThat(!input.ranked || (scan && !substring), "ranked_content_required", 422);
    const availableChannels = localChannels(this.host);
    const useRanked =
      input.ranked ??
      (Boolean(scan && !substring) &&
        isNaturalLanguageQuery(term, !!availableChannels && !availableChannels.unavailable));
    const channels = useRanked ? availableChannels : undefined;
    const coverage = scanCounts();
    const terms = term.toLowerCase().split(/\s+/u).filter(Boolean);
    const matches = (values: (string | undefined)[]) => {
      const fields = values.map((s) => s?.toLowerCase());
      return terms.every((t) =>
        fields.some((f) => f && (identifierTerms(t) ? identifierIndex(f, t) >= 0 : f.includes(t))),
      );
    };
    const filter = !scan && terms.length ? matches : undefined;
    const source = isShared
      ? this.releases.catalog(rooms, beforeReleaseId, filter, { roomId, workId })
      : collection === "accepted"
        ? this.accepted(rooms, roomId, workId)
        : collection === "delivered"
          ? this.delivered(rooms, roomId, workId)
          : this.deliverables(rooms, roomId, workId);

    const policy = digest([
      collection,
      projectId,
      project?.sources,
      roomId,
      workId,
      field,
      term,
      status,
      !!substring,
      useRanked,
      channels?.revision,
    ]);

    const cardStamp = (card: any) =>
      "releaseId" in card ? releaseStamp(card) : "acceptanceId" in card ? card.acceptanceId : card.deliveryId;

    if (useRanked) {
      const wc = parseRankedWindowCursor(cursor);
      const cursorParts = cursor?.split(".") ?? [];
      if (cursorParts.length === 5) {
        requireThat(cursorParts[0] === fingerprint([policy, "ranked_window"]), "stale_cursor");
      }
      const progress = searchProgress<string>(wc.baseCursor, (k) => k);
      const continuingWindow = wc.rankIndex > 0 && wc.windowStart !== undefined && !!wc.windowHash;
      const transitioningFromRankedCursor = !continuingWindow && Boolean(wc.windowHash && wc.slotOffset > 0);
      const windowStart = continuingWindow ? wc.windowStart! : wc.slotOffset;
      let windowEnd = wc.slotOffset;
      let scannedSlot = 0;
      let hasMoreSlots = false;
      const priorWindowHash = createHash("sha256");
      const endWindowHash = createHash("sha256");
      const slotKeys: string[] = [];
      const docs: { key: string; value: ReturnType<WorkResults["buildRow"]>; text: string; weight?: number }[] = [];

      for (const { original, card } of source) {
        const scope = project && this.works.get(card.workId)?.project;
        if (scope && scope.id !== project?.id) continue;
        if (status && card.status !== status) continue;
        if (!original) continue;
        const stamp = cardStamp(card);
        const slotKey = stamp + "/" + card.ref;
        const slotIdentity = JSON.stringify([slotKey, card.workId, card.workRevision]);
        const bytes = originalSize(original);
        if (continuingWindow) {
          if (scannedSlot < windowStart) {
            progress.take(slotKey);
            slotKeys.push(slotKey);
            priorWindowHash.update(slotIdentity);
            endWindowHash.update(slotIdentity);
            scannedSlot++;
            continue;
          }
          if (scannedSlot >= wc.slotOffset) {
            hasMoreSlots = true;
            break;
          }
          progress.take(slotKey);
          slotKeys.push(slotKey);
          endWindowHash.update(slotIdentity);
          scannedSlot++;
        } else {
          if (!progress.isPastSkip()) {
            progress.take(slotKey);
            slotKeys.push(slotKey);
            priorWindowHash.update(slotIdentity);
            endWindowHash.update(slotIdentity);
            scannedSlot++;
            continue;
          }
          if (docs.length >= pageLimit || !scan!.fits(bytes)) {
            hasMoreSlots = true;
            break;
          }
          const taken = progress.take(slotKey);
          slotKeys.push(slotKey);
          if (!taken) {
            priorWindowHash.update(slotIdentity);
            endWindowHash.update(slotIdentity);
            scannedSlot++;
            continue;
          }
          endWindowHash.update(slotIdentity);
          scannedSlot++;
          windowEnd = scannedSlot;
        }
        const text = scan!.read(coverage, bytes, () => this.publications.bytes(original));
        if (text === undefined) continue;
        const row = this.buildRow(original, card, stamp);
        const weight =
          card.status === "accepted"
            ? 1.25
            : card.status === "delivered"
              ? 1.15
              : card.status === "current"
                ? 1.1
                : 0.35;
        docs.push({ key: JSON.stringify([stamp, card.ref]), value: row, text, weight });
      }

      if (cursorParts.length === 2) progress.verifyPrefix(policy);
      const { windowEnd: resolvedWindowEnd, windowHash, windowEndDigest } = finalizeRankedWindow({
        wc,
        continuingWindow,
        transitioningFromRankedCursor,
        windowStart,
        windowEnd,
        scannedSlot,
        priorWindowHash,
        endWindowHash,
        docs: docs.map((d) => ({
          key: d.key,
          text: d.text,
          revision: d.value.workRevision ?? 0,
          hash: d.value.hash ?? null,
        })),
        semanticRevision: channels?.revision,
      });
      windowEnd = resolvedWindowEnd;

      return thenMap(
        rankOriginals(docs, term, channels, this.host.retrievalIndex()),
        (page) => {
          opts.recheck?.();
          const filterOpts = { collection, projectId, roomId, workId, status };
          const startIdx = continuingWindow ? wc.rankIndex : 0;
          const results: ReturnType<WorkResults["buildRow"]>[] = [];
          const resultRankIndex: number[] = [];
          let stoppedMidWindow = false;
          let nextRankIdx = startIdx;
          for (let i = startIdx; i < page.results.length; i++) {
            const { value, passage } = page.results[i]!;
            if (!this.verifyLiveRow(value, filterOpts)) continue;
            if (results.length >= pageLimit) {
              stoppedMidWindow = true;
              nextRankIdx = i;
              break;
            }
            results.push({ ...value, ...passage });
            resultRankIndex.push(i);
            nextRankIdx = i + 1;
          }
          const more = stoppedMidWindow || hasMoreSlots;
          let continuation: string | null;
          if (stoppedMidWindow) {
            continuation = `${fingerprint([policy, "ranked_window"])}.${windowEnd}.${nextRankIdx}.${windowStart}.${windowHash}`;
          } else if (cursorParts.length === 5) {
            continuation =
              more && windowEnd > 0
                ? `${fingerprint([policy, "ranked_window"])}.${windowEnd}.0.0.${windowEndDigest}`
                : null;
          } else if (slotKeys.length === 0) {
            continuation = null;
          } else {
            continuation = progress.nextCursor(policy, more);
          }
          const response = {
            project: project?.title,
            results,
            nextBeforeReleaseId: null as string | null,
            nextCursor: continuation,
            coverage,
            ranking: page.ranking,
          };
          const meta: PreparedResultsMeta = {
            policy,
            cursorPartsLength: cursorParts.length,
            more,
            nextCursor: continuation,
            cursorFromPrefix: progress.cursorFromPrefix,
            slotKeys,
            rankedWindow: {
              windowStart,
              windowEnd,
              windowHash,
              windowEndDigest,
              hasMoreSlots,
              resultRankIndex,
              ...(stoppedMidWindow
                ? { rankedContinuation: { slotOffset: windowEnd, rankIndex: nextRankIdx, windowStart, windowHash } }
                : {}),
            },
          };
          return { response, meta };
        },
      );
    }

    if (!releasePage && cursor) {
      requireThat(cursor.split(".").length !== 5, "stale_cursor");
    }
    const progress = searchProgress<string>(cursor, (k) => k);
    const slotKeys: string[] = [];
    const resultSlotEndIndex: number[] = [];
    const results: ReturnType<WorkResults["buildRow"]>[] = [];
    let more = false;
    for (const { original, card, itemName } of source) {
      const scope = project && this.works.get(card.workId)?.project;
      if (scope && scope.id !== project?.id) continue;
      if (status && card.status !== status) continue;
      if (scan && !original) continue;
      if (
        !isShared &&
        filter &&
        !filter([card.objective, card.name, itemName, this.host.bus.conversations.get(card.sourceRoomId)?.title])
      )
        continue;
      const stamp = cardStamp(card);
      const slotKey = stamp + "/" + card.ref;
      if (!releasePage && !progress.isPastSkip()) {
        progress.take(slotKey);
        slotKeys.push(slotKey);
        continue;
      }
      const bytes = scan && original ? originalSize(original) : 0;
      if (results.length >= pageLimit || (scan && !scan.fits(bytes))) {
        more = true;
        break;
      }
      if (!releasePage) {
        const taken = progress.take(slotKey);
        slotKeys.push(slotKey);
        if (!taken) continue;
      }
      const load = () => original && this.publications.bytes(original);
      const passage = scan ? scan.inspect(coverage, bytes, load) : undefined;
      if (scan && !passage) continue;
      results.push(this.buildRow(original, card, stamp, passage));
      resultSlotEndIndex.push(slotKeys.length);
    }
    const last = results.at(-1);
    let continuation: string | null | undefined;
    if (!releasePage) {
      if (slotKeys.length === 0) {
        progress.verifyPrefix(policy);
        continuation = null;
      } else {
        continuation = progress.nextCursor(policy, more);
      }
    }
    const response = {
      project: project?.title,
      results,
      nextBeforeReleaseId: releasePage && more && last && "releaseId" in last ? (last.releaseId as string) : null,
      ...(!releasePage ? { nextCursor: continuation! } : {}),
      ...(scan ? { coverage } : {}),
      ranking: undefined as { engine: string; incomplete: boolean; scope: "window"; semantic?: unknown } | undefined,
    };
    const meta: PreparedResultsMeta = {
      policy,
      cursorPartsLength: cursor ? cursor.split(".").length : 0,
      more,
      nextCursor: continuation ?? null,
      cursorFromPrefix: progress.cursorFromPrefix,
      slotKeys,
      resultSlotEndIndex,
    };
    return { response, meta };
  }

  private list(input: z.output<typeof query>, opts: { recheck?: () => void } = {}) {
    return thenMap(this.listPrepared(input, opts), (p) => p.response);
  }

  searchPrepared(input: z.output<typeof query>, opts: { recheck?: () => void } = {}) {
    return this.listPrepared(input, opts);
  }

  search(input: z.output<typeof query>, opts: { recheck?: () => void } = {}) {
    return this.list(input, opts);
  }

  register() {
    this.host.tool(
      "keelbay_work_results",
      "Browse shared versions, accepted outputs, live delivered results, or combined deliverables. Filter by projectId, roomId, or workId. Choose content for literal or ranked passages in authorized originals. Check coverage and nextCursor even on empty pages.",
      query,
      true,
      (_, input, guard) => this.list(input, { recheck: guard }),
      (actor) => actor === "user",
    );
  }
}
