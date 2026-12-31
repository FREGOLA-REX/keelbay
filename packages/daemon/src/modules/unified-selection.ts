import type { ReaderConnection } from "../identity.js";
import { type Context, type PreparedSearchRecord, type PreparedSearchResult } from "./context.js";
import { canSearchAttachmentContent, canSearchAttachmentNames } from "./context-tools.js";
import { type Host, type Supply, type TurnOrigin } from "./host.js";
import type { OwnerMemoryEntry } from "./learning/asset-recall.js";
import type { Registry } from "./learning/registry.js";
import type { Work } from "./model.js";
import type { Publications } from "./publications.js";
import { type WorkResults } from "./work-results.js";
import { extractEpisodeSnippet, type WorkReadAuthority, type EpisodeEntry, reverifyLiveEpisode } from "./episode-projection.js";
import { type SearchBranches, type UnifiedInput } from "./unified-contract.js";

type ReadScope = {
  host: Host;
  actor: string;
  input: UnifiedInput;
  limit: number;
  reader?: ReaderConnection;
  origin?: TurnOrigin;
  ctx?: Context;
  registry?: Registry;
  records: ReadonlyMap<string, Work>;
  workAccess?: WorkReadAuthority;
  resultsService?: WorkResults;
  publications?: Publications;
};

/** Refresh every branch against the same request identity before budgeting or recording reads. */
export function selectLive(scope: ReadScope, branches: SearchBranches, wasAsync: boolean) {
  const { host, actor, input, limit, reader, origin, ctx, registry, records, workAccess, resultsService, publications } = scope;
  const isOwner = actor === "user";
  const { msgPrepared, attNamePrepared, attContentPrepared, memBranch, epPrepared, resPrepared } = branches;
  const verifySearchMatch = (
    prepared: PreparedSearchResult,
    idx: number,
    isAttachment: boolean,
  ): { match: any; record: PreparedSearchRecord } | undefined => {
    const match = prepared.response.matches[idx];
    const rec = prepared.meta.matchRecords[idx];
    if (!match || !rec) return undefined;
    if (!wasAsync || isOwner || !ctx) return { match, record: rec };
    try {
      const live = ctx.read(actor, rec.ref, input.roomId, reader, origin, {
        metadataOnly: isAttachment && !prepared.meta.contents,
      });
      if (rec.messageId && rec.revision !== undefined) {
        const src = host.sourceMessage(rec.messageId);
        if (!src || src.revision !== rec.revision) return undefined;
        if (isAttachment && rec.attachmentOffset !== undefined) {
          const atts = [...host.bus.messageAttachments(src)];
          const file = atts[rec.attachmentOffset];
          if (!file || (rec.attachmentVersion !== undefined && file.version !== rec.attachmentVersion)) {
            return undefined;
          }
        }
      }
      return { match, record: { ...rec, parents: live.parents } };
    } catch {
      return undefined;
    }
  };

  // 4a. Messages
  const survivingMsgs: { match: any; record: PreparedSearchRecord; origIdx: number }[] = [];
  if (msgPrepared) {
    for (let i = 0; i < msgPrepared.response.matches.length; i++) {
      const verified = verifySearchMatch(msgPrepared, i, false);
      if (verified) survivingMsgs.push({ ...verified, origIdx: i });
    }
  }

  // 4b. Attachments (re-check turn file permissions too after async await!)
  const liveCanNames = canSearchAttachmentNames(actor, reader);
  const liveCanContent = canSearchAttachmentContent(host, actor, origin, reader);
  const survivingAttName: { match: any; record: PreparedSearchRecord; origIdx: number }[] = [];
  if (attNamePrepared && liveCanNames) {
    for (let i = 0; i < attNamePrepared.response.matches.length; i++) {
      const verified = verifySearchMatch(attNamePrepared, i, true);
      if (verified) survivingAttName.push({ ...verified, origIdx: i });
    }
  }
  const survivingAttContent: { match: any; record: PreparedSearchRecord; origIdx: number }[] = [];
  if (attContentPrepared && liveCanNames && liveCanContent) {
    for (let i = 0; i < attContentPrepared.response.matches.length; i++) {
      const verified = verifySearchMatch(attContentPrepared, i, true);
      if (verified) survivingAttContent.push({ ...verified, origIdx: i });
    }
  }

  // Merge & dedup attachments by source|messageId|revision|attachmentOffset (keeping richer content hit!)
  type MergedAttachment = {
    item: Record<string, unknown>;
    parents: string[];
    namePos?: number; // index into survivingAttName
    contentPos?: number; // index into survivingAttContent
  };
  const attKey = (m: any) =>
    m.messageId
      ? `${m.source ?? ""}|${m.messageId}|${m.revision ?? ""}|${m.attachmentOffset ?? ""}`
      : `${m.source ?? ""}|${m.ref ?? ""}`;
  const contentByKey = new Map<string, { pos: number; entry: (typeof survivingAttContent)[number] }>();
  for (let pos = 0; pos < survivingAttContent.length; pos++) {
    const entry = survivingAttContent[pos]!;
    const k = attKey(entry.match);
    if (!contentByKey.has(k)) contentByKey.set(k, { pos, entry });
  }
  const mergedAllAttachments: MergedAttachment[] = [];
  const usedContentPos = new Set<number>();
  for (let pos = 0; pos < survivingAttName.length; pos++) {
    const nEntry = survivingAttName[pos]!;
    const k = attKey(nEntry.match);
    const cHit = contentByKey.get(k);
    if (cHit) {
      usedContentPos.add(cHit.pos);
      mergedAllAttachments.push({
        item: { ...cHit.entry.match, matchedIn: ["name", "content"] },
        parents: [...new Set([...nEntry.record.parents, ...cHit.entry.record.parents])],
        namePos: pos,
        contentPos: cHit.pos,
      });
    } else {
      mergedAllAttachments.push({
        item: { ...nEntry.match, matchedIn: ["name"] },
        parents: nEntry.record.parents,
        namePos: pos,
      });
    }
  }
  for (let pos = 0; pos < survivingAttContent.length; pos++) {
    if (usedContentPos.has(pos)) continue;
    const cEntry = survivingAttContent[pos]!;
    mergedAllAttachments.push({
      item: { ...cEntry.match, matchedIn: ["content"] },
      parents: cEntry.record.parents,
      contentPos: pos,
    });
  }
  // Apply per-group `limit` cap to merged attachments cleanly
  const survivingAttachments = mergedAllAttachments.slice(0, limit);

  // 4c. Memories
  let survivingOwnerMems: OwnerMemoryEntry[] = [];
  let survivingAgentMems: Supply[] = [];
  let memNeedsQuery = false;
  if (memBranch?.kind === "owner") {
    survivingOwnerMems =
      wasAsync && registry
        ? memBranch.meta.entries.filter((entry) =>
            registry.recall.verifyLiveOwnerMemory(entry.version, memBranch.meta.filter),
          )
        : [...memBranch.meta.entries];
  } else if (memBranch?.kind === "agent") {
    if (memBranch.response?.needsQuery) {
      memNeedsQuery = true;
    } else {
      const rawEntries = memBranch.meta.entries;
      survivingAgentMems =
        wasAsync && registry
          ? rawEntries.filter((entry) => registry.recall.verifyLiveSupply("memory", memBranch.meta.scope, entry))
          : [...rawEntries];
    }
  }

  // 4d. Episodes
  const survivingEpisodes: { ep: EpisodeEntry; key: string }[] = [];
  if (epPrepared) {
    for (let i = 0; i < epPrepared.response.episodes.length; i++) {
      let ep = epPrepared.response.episodes[i]!;
      const key = epPrepared.meta.entryKeys[i]!;
      if (wasAsync && !isOwner) {
        const checked = reverifyLiveEpisode(host, records, ctx, actor, ep, input, workAccess, publications, origin, reader);
        if (!checked) continue;
        ep = checked.ep;
        if (checked.freshText !== undefined) {
          const snippet = extractEpisodeSnippet(checked.freshText, input.query);
          ep = snippet ? { ...ep, snippet } : { ...ep, snippet: undefined };
        }
      }
      survivingEpisodes.push({ ep, key });
    }
  }

  // 4e. Results (re-verify live validity when ANY branch was async)
  const survivingResults: { row: any; origIdx: number }[] = [];
  if (resPrepared) {
    const resultFilter = {
      collection: "deliverables" as const,
      projectId: input.projectId,
      roomId: input.roomId,
      workId: input.workId,
    };
    for (let i = 0; i < resPrepared.response.results.length; i++) {
      const row = resPrepared.response.results[i];
      if (wasAsync && resultsService && !resultsService.verifyLiveRow(row, resultFilter)) continue;
      survivingResults.push({ row, origIdx: i });
    }
  }
  return {
    survivingMsgs, survivingAttName, survivingAttContent, survivingAttachments, survivingEpisodes,
    survivingResults, survivingAgentMems, survivingOwnerMems, memNeedsQuery, liveCanNames, liveCanContent,
  };
}
export type LiveSelection = ReturnType<typeof selectLive>;
