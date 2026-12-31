import { z } from "zod";
import type { ReaderConnection } from "../identity.js";
import { type Context, type PreparedSearchResult } from "./context.js";
import { canSearchAttachmentContent, canSearchAttachmentNames } from "./context-tools.js";
import { historyGrants } from "./history-contract.js";
import { type Host, id, Rejected, requireThat, text, type TurnOrigin } from "./host.js";
import type { Registry } from "./learning/registry.js";
import type { Work } from "./model.js";
import { type Publications } from "./publications.js";
import { isPromiseLike, thenMap } from "./retrieval.js";
import type { WorkService } from "./work.js";
import { type WorkResults } from "./work-results.js";
import { collectEpisodeParents, maySearchWorkHistory, type WorkReadAuthority } from "./episode-projection.js";
import { searchEpisodes, searchEpisodesPrepared, type PreparedEpisodesResult } from "./episode-search.js";
import {
  type GroupStatus,
  type MemBranch,
  type OwnerMemResult,
  type AgentMemResult,
  type PreparedResultsBranch,
  unifiedQuery,
  emptyGroupCoverage,
  emptyAttachmentsCoverage,
} from "./unified-contract.js";
import { selectLive } from "./unified-selection.js";
import { fitUnifiedPage } from "./unified-page.js";

export { searchEpisodes, searchEpisodesPrepared } from "./episode-search.js";
export type { EpisodeEntry } from "./episode-projection.js";
export type { GroupStatus, GroupCoverage, ContinueHint, AttachmentsCoverage } from "./unified-contract.js";

// Work is the sole writer of revisions, attempts and dependencies. An
// episode is a rebuildable navigation projection, never a source receipt.
export function registerEpisodes(
  host: Host,
  records: ReadonlyMap<string, Work>,
  publications?: Publications,
  resultsService?: WorkResults,
  workAccess?: WorkReadAuthority,
) {
  host.tool(
    "keelbay_work_episodes",
    "Find a request across Work revisions, deliverable summaries, redo reasons, handoffs, results, and authorized native session phases. Reopen a specific attempt via work_get and work_open.",
    z.strictObject({
      query: text.max(512),
      roomId: id.optional(),
      projectId: id.optional(),
      workId: id.optional(),
      ranked: z.boolean().optional(),
      limit: z.int().min(1).max(30).optional(),
      cursor: id.optional(),
    }),
    true,
    (actor, input, guard, origin, reader) => searchEpisodes(host, records, publications, actor, input, guard, workAccess, origin, reader),
    (actor) => {
      if (actor === "user") return true;
      const s = host.bus.sessions.get(actor);
      return !!s && !s.archivedAt && s.communicationEnabled && s.provider !== "reader";
    },
  );

  host.tool(
    "keelbay_unified_search",
    "Search across permitted messages, room attachments, approved memories, work/native episodes, and (for owner) accepted and live delivered work results in one grouped view under strict per-object authorization boundaries. For sourceSummary.gapCursor call keelbay_search with gapCursor, the same query and scope, and the group field (text, attachmentName or attachmentText).",
    unifiedQuery,
    true,
    (actor, input, guard, origin: TurnOrigin | undefined, reader?: ReaderConnection) => {
      guard?.();
      requireThat(!(input.ranked && input.substring), "ranked_query_required", 422);
      const limit = input.limit ?? 6;
      const isOwner = actor === "user";
      const ctx = host.service<Context>("context");
      const registry = host.service<Registry>("learning");

      // ── Step 1: Build UnifiedScopePlan BEFORE running any branch ──
      const project = input.projectId ? ctx?.activeProject(input.projectId) : undefined;
      requireThat(!input.projectId || project, "project_unavailable", 404);

      let contradictory = false;
      if (input.roomId && project && !project.sources.includes(input.roomId)) {
        contradictory = true;
      }
      if (input.workId) {
        const w = records.get(input.workId);
        const auth = workAccess ?? host.service<WorkService>("work");
        if (!w) {
          contradictory = true;
        } else {
          if (!isOwner && !maySearchWorkHistory(host, actor, w, auth)) contradictory = true;
          if (!contradictory && input.roomId && w.roomId !== input.roomId) contradictory = true;
          if (!contradictory && project) {
            if (!project.sources.includes(w.roomId)) contradictory = true;
            else if (![...w.history, w].some((rev) => !rev.project || rev.project.id === project.id)) {
              contradictory = true;
            }
          }
          if (!contradictory && input.attemptId) {
            const att = w.attempts.find((a) => a.id === input.attemptId);
            if (!att || (!isOwner && (!auth || !auth.canReadAttempt(actor, w, att)))) {
              contradictory = true;
            }
          }
        }
      }

      if (contradictory) {
        return {
          groups: {
            messages: [],
            attachments: [],
            memories: [],
            episodes: [],
            ...(isOwner ? { results: [] } : {}),
          },
          coverage: {
            messages: input.workId
              ? emptyGroupCoverage("inapplicable", "work_scope_not_applicable")
              : emptyGroupCoverage("ok"),
            attachments: input.workId
              ? emptyAttachmentsCoverage("inapplicable", "work_scope_not_applicable")
              : emptyAttachmentsCoverage("ok"),
            memories:
              !registry || !registry.runtime.enabled("memory")
                ? emptyGroupCoverage("unavailable", "memory_disabled")
                : input.workId && !input.attemptId
                  ? emptyGroupCoverage("inapplicable", "work_scope_not_applicable")
                  : emptyGroupCoverage("ok"),
            episodes: emptyGroupCoverage("ok"),
            results: isOwner && resultsService ? emptyGroupCoverage("ok") : emptyGroupCoverage("unavailable", "owner_only"),
          },
        };
      }

      // ── Step 2: Launch all applicable branches with { deferCommit: true, recheck: guard } ──
      // 2a. Messages
      let msgReason: string | undefined;
      let msgStatus: GroupStatus = "ok";
      let msgOrP: PreparedSearchResult | Promise<PreparedSearchResult> | undefined;
      if (input.workId) {
        msgStatus = "inapplicable";
        msgReason = "work_scope_not_applicable";
      } else if (!ctx) {
        msgStatus = "unavailable";
        msgReason = "module_unavailable";
      } else {
        msgOrP = ctx.searchPrepared(
          actor,
          {
            query: input.query,
            roomId: input.roomId,
            projectId: input.projectId,
            ranked: input.ranked,
            substring: input.substring,
            limit,
          },
          reader,
          origin,
          { deferCommit: true, recheck: guard },
        );
      }

      // 2b. Attachments (name + content sub-channels)
      let attNameStatus: GroupStatus = "ok";
      let attNameReason: string | undefined;
      let attNameOrP: PreparedSearchResult | Promise<PreparedSearchResult> | undefined;
      let attContentStatus: GroupStatus = "ok";
      let attContentReason: string | undefined;
      let attContentOrP: PreparedSearchResult | Promise<PreparedSearchResult> | undefined;

      if (input.workId) {
        attNameStatus = "inapplicable";
        attNameReason = "work_scope_not_applicable";
        attContentStatus = "inapplicable";
        attContentReason = "work_scope_not_applicable";
      } else if (!ctx) {
        attNameStatus = "unavailable";
        attNameReason = "module_unavailable";
        attContentStatus = "unavailable";
        attContentReason = "module_unavailable";
      } else {
        if (!canSearchAttachmentNames(actor, reader)) {
          attNameStatus = "unavailable";
          attNameReason = "direct_room_required";
          attContentStatus = "unavailable";
          attContentReason = "direct_room_required";
        } else {
          attNameOrP = ctx.searchPrepared(
            actor,
            {
              query: input.query,
              field: "attachmentName",
              roomId: input.roomId,
              projectId: input.projectId,
              ranked: input.ranked,
              substring: input.substring,
              limit,
            },
            reader,
            origin,
            { deferCommit: true, recheck: guard },
          );
          if (!canSearchAttachmentContent(host, actor, origin, reader)) {
            attContentStatus = "unavailable";
            attContentReason = "file_access_denied";
          } else if (!host.artifactBytes) {
            attContentStatus = "unavailable";
            attContentReason = "file_access_unavailable";
          } else {
            attContentOrP = ctx.searchPrepared(
              actor,
              {
                query: input.query,
                field: "attachmentText",
                roomId: input.roomId,
                projectId: input.projectId,
                ranked: input.ranked,
                substring: input.substring,
                limit,
              },
              reader,
              origin,
              { deferCommit: true, recheck: guard },
            );
          }
        }
      }

      // 2c. Memories
      let memStatus: GroupStatus = "ok";
      let memReason: string | undefined;
      let memOrP: MemBranch | Promise<MemBranch> = undefined;

      if (!registry || !registry.runtime.enabled("memory")) {
        memStatus = "unavailable";
        memReason = "memory_disabled";
      } else if (isOwner) {
        if (input.workId) {
          memStatus = "inapplicable";
          memReason = "work_scope_not_applicable";
        } else {
          const p = registry.recall.lookupOwnerMemoryPrepared(
            {
              query: input.query,
              roomId: input.roomId,
              projectId: input.projectId,
              ranked: input.ranked,
              substring: input.substring,
              limit,
            },
            { recheck: guard },
          );
          memOrP = thenMap(p, (res): OwnerMemResult => ({ kind: "owner", response: res.response, meta: res.meta }));
        }
      } else {
        if (reader) {
          memStatus = "unavailable";
          memReason = "reader_not_permitted";
        } else if (origin?.assignment && (!input.workId || input.attemptId !== origin.assignment)) {
          memStatus = "unavailable";
          memReason = "turn_assignment_required";
        } else if (input.workId && !input.attemptId) {
          memStatus = "inapplicable";
          memReason = "work_scope_not_applicable";
        } else if (!input.workId && input.attemptId) {
          memStatus = "unavailable";
          memReason = "work_scope_required";
        } else if (input.roomId && input.projectId && !input.workId) {
          memStatus = "unavailable";
          memReason = "ambiguous_scope";
        } else {
          const memInput = {
            query: input.query,
            roomId: input.roomId,
            projectId: input.workId ? undefined : input.projectId,
            workId: input.workId,
            attemptId: input.attemptId,
            ranked: input.ranked,
            substring: input.substring,
            limit,
          };
          try {
            const p = registry.recall.lookupPrepared("memory", actor, memInput, origin, {
              deferCommit: true,
              recheck: guard,
            });
            memOrP = thenMap(p, (res): AgentMemResult => ({ kind: "agent", response: res.response, meta: res.meta }));
          } catch (err) {
            if (err instanceof Rejected) {
              memStatus = "unavailable";
              memReason = err.message;
            } else {
              throw err;
            }
          }
        }
      }

      // 2d. Episodes
      let epStatus: GroupStatus = "ok";
      let epReason: string | undefined;
      let epOrP: PreparedEpisodesResult | Promise<PreparedEpisodesResult> | undefined;
      if (!isOwner && input.roomId) {
        const member = host.member(input.roomId, actor);
        if (!member || member.historyScope === "none") {
          epStatus = "unavailable";
          epReason = "room_access_denied";
        }
      }
      if (epStatus === "ok") {
        epOrP = searchEpisodesPrepared(
          host,
          records,
          publications,
          actor,
          {
            query: input.query,
            roomId: input.roomId,
            projectId: input.projectId,
            workId: input.workId,
            ranked: input.ranked,
            limit,
          },
          guard,
          workAccess,
          origin,
          reader,
        );
      }

      // 2e. Results (owner-only: deliverables = accepted + live delivered)
      let resStatus: GroupStatus = isOwner && resultsService ? "ok" : "unavailable";
      let resReason: string | undefined = !isOwner ? "owner_only" : !resultsService ? "module_unavailable" : undefined;
      let resOrP: PreparedResultsBranch | Promise<PreparedResultsBranch> = undefined;
      if (resStatus === "ok" && resultsService) {
        resOrP = resultsService.searchPrepared(
          {
            collection: "deliverables",
            field: "content",
            query: input.query,
            projectId: input.projectId,
            roomId: input.roomId,
            workId: input.workId,
            ranked: input.ranked,
            substring: input.substring,
            limit,
          },
          { recheck: guard },
        );
      }

      const wasAsync =
        isPromiseLike(msgOrP) ||
        isPromiseLike(attNameOrP) ||
        isPromiseLike(attContentOrP) ||
        isPromiseLike(memOrP) ||
        isPromiseLike(epOrP) ||
        isPromiseLike(resOrP);

      const finalize = (
        msgPrepared: PreparedSearchResult | undefined,
        attNamePrepared: PreparedSearchResult | undefined,
        attContentPrepared: PreparedSearchResult | undefined,
        memBranch: MemBranch,
        epPrepared: PreparedEpisodesResult | undefined,
        resPrepared: PreparedResultsBranch,
      ) => {
        guard?.();
        const branches = { msgPrepared, attNamePrepared, attContentPrepared, memBranch, epPrepared, resPrepared };
        const live = selectLive(
          { host, actor, input, limit, reader, origin, ctx, registry, records, workAccess, resultsService, publications },
          branches, wasAsync,
        );
        if (live.memNeedsQuery) {
          memStatus = "unavailable";
          memReason = "query_required";
        }
        const page = fitUnifiedPage(input, isOwner, !!ctx, branches, {
          msgStatus, msgReason, attNameStatus, attNameReason, attContentStatus, attContentReason,
          memStatus, memReason, epStatus, epReason, resStatus, resReason,
        }, live);

        // ── Step 7: Final recheck + SINGLE atomic commit ONLY for actually-returned items ──
        guard?.();
        if (!isOwner) {
          const finalParents = new Set<string>();
          for (const rec of page.messageReads) {
            for (const p of rec.parents) finalParents.add(p);
          }
          for (const att of page.attachmentReads) {
            for (const p of att.parents) finalParents.add(p);
          }
          for (const ep of page.response.groups.episodes) {
            for (const p of collectEpisodeParents(host, records, ctx, ep)) finalParents.add(p);
          }
          const finalGrants = historyGrants(page.messageReads.map((r) => r.ref));
          const finalAgentMemories = page.supplied;
          if (finalParents.size || finalGrants.size || finalAgentMemories.length) {
            host.store.tx.run((tx) => {
              if (finalParents.size) host.inherit(actor, finalParents, "search", tx);
              if (finalGrants.size) {
                host.store.reads.excerpts(tx, actor, host.bus.sessions.get(actor)?.bindingEpoch ?? 1, finalGrants);
                if (!reader) host.service<WorkService>("work")?.history.record(tx, actor, origin, finalGrants);
              }
              if (finalAgentMemories.length && memBranch?.kind === "agent") {
                host.recordSupply(memBranch.meta.scope, finalAgentMemories, "memory_search", { tx });
              }
            });
          }
        }

        return page.response;
      };

      if (wasAsync) {
        return Promise.all([msgOrP, attNameOrP, attContentOrP, memOrP, epOrP, resOrP]).then(
          ([m, an, ac, mem, ep, res]) => finalize(m, an, ac, mem, ep, res),
        );
      }
      return finalize(
        msgOrP as PreparedSearchResult | undefined,
        attNameOrP as PreparedSearchResult | undefined,
        attContentOrP as PreparedSearchResult | undefined,
        memOrP as MemBranch,
        epOrP as PreparedEpisodesResult | undefined,
        resOrP as PreparedResultsBranch,
      );
    },
    (actor) => {
      if (actor === "user") return true;
      const s = host.bus.sessions.get(actor);
      return !!s && !s.archivedAt && s.communicationEnabled && s.provider !== "reader";
    },
  );
}
