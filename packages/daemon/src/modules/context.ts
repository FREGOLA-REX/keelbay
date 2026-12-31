import type { WorkService } from "./work.js";
import type { ReaderConnection } from "../identity.js";
import type { UnitOfWork } from "@keelbay/core";
import { localChannels } from "./semantic.js";
import { isNaturalLanguageQuery, isPromiseLike, thenMap } from "./retrieval.js";
import { historyPage, type Search } from "./history-page.js";
import { type Plugin, requireThat, type TurnOrigin } from "./host.js";
import { fingerprint } from "./catalog.js";
import { registerAccessHistory } from "./access-history.js";
import { registerContext } from "./context-tools.js";
import {
  historyGrants,
  HISTORY_PAGE_WIRE_BUDGET_BYTES,
  PLACEHOLDER_CURSOR,
  defaultHistoryLimit,
  searchNotice,
  fitDetails,
  gapPosition,
  summarizeCoverage,
  compactCoverageSources,
  type CoverageSourceSummary,
  type CoverageScanSummary,
} from "./history-contract.js";
import { HistoryReader } from "./history-reader.js";
import type { PreparedSearchResult, PreparedSearchRecord, PreparedSearchCursorState } from "./history-continuation.js";

export { shareSchema } from "./catalog.js";
export { computeSearchContinuation, type PreparedSearchRecord, type PreparedSearchResult } from "./history-continuation.js";
export { HISTORY_PAGE_WIRE_BUDGET_BYTES } from "./history-contract.js";

export class Context extends HistoryReader {
  searchPrepared(
    actor: string,
    input: Search,
    reader?: ReaderConnection,
    turn?: TurnOrigin,
    opts: { deferCommit?: boolean; recheck?: () => void } = {},
    _retried = false,
  ): PreparedSearchResult | Promise<PreparedSearchResult> {
    opts.recheck?.();
    const { query, field, ranked, substring = false, limit, cursor, forHandoff, ...filter } = input;
    const contents = field === "attachmentText";
    const files = field === "attachmentName" || contents;
    requireThat(!files || (!forHandoff && !filter.handoffId && !reader), "direct_room_required", 403);
    const permitted = this.scopes(actor, filter, reader);
    const scopes = files
      ? permitted.filter((s) => !s.grantId && this.host.bus.conversations.get(s.source)?.kind === "room")
      : permitted;
    const purpose = files ? "files" : forHandoff ? "select" : reader ? "paired" : "read";
    const availableChannels = localChannels(this.host);
    const effectiveRanked =
      ranked ??
      (!filter.handoffId &&
        !substring &&
        !forHandoff &&
        (!field || field === "text") &&
        isNaturalLanguageQuery(query, !!availableChannels && !availableChannels.unavailable));
    const epochBefore = this.host.store.provenance.epoch;
    const computePolicy = (manifestHex?: string) =>
      fingerprint([
        actor,
        effectiveRanked,
        effectiveRanked && availableChannels?.revision,
        files ? { ...filter, field } : filter,
        query,
        substring,
        forHandoff,
        manifestHex,
        scopes.map((s) => {
          const index = this.indexed(s);
          return [
            s.authority,
            manifestHex ? undefined : this.host.bus.messageVersion(s.source),
            manifestHex ? undefined : index?.cursor,
            manifestHex ? undefined : this.host.bus.nativeCheckpoints.get(s.source)?.cursor,
            ...(index ? [this.host.store.history.projection] : []),
          ];
        }),
      ]);
    const pageOrPromise = historyPage(
      input,
      scopes,
      (scope) => (files ? { source: scope.source, state: "attachments" } : this.coverage(scope)),
      (scope, term) => this.records(actor, scope, term, undefined, purpose, turn, reader),
      this.host.artifactBytes,
      effectiveRanked ? availableChannels : undefined,
      effectiveRanked ? this.host.retrievalIndex() : undefined,
      {
        wireBudgetBytes: HISTORY_PAGE_WIRE_BUDGET_BYTES,
        verifyPolicy: files ? computePolicy(undefined) : undefined,
        noticeText: searchNotice(contents, files, true),
        recheck:
          actor === "user"
            ? undefined
            : (entry) => {
                try {
                  this.read(actor, entry.ref, filter.roomId, reader, turn, { metadataOnly: field === "attachmentName" });
                  if (entry.messageId && entry.revision !== undefined) {
                    const src = this.host.sourceMessage(entry.messageId);
                    if (!src || src.revision !== entry.revision) return false;
                  }
                  return true;
                } catch {
                  return false;
                }
              },
      },
    );
    const wasAsync = isPromiseLike(pageOrPromise);
    return thenMap(pageOrPromise, (page): PreparedSearchResult | Promise<PreparedSearchResult> => {
      opts.recheck?.();
      let { matches } = page;
      const { nextCursor, coverage, manifest } = page;
      let more = page.more;
      let truncatedByBudget = "truncatedByBudget" in page ? Boolean(page.truncatedByBudget) : false;
      let keptIndices: number[] | undefined;
      let keptParents: string[][] | undefined;
      // 3-stage async MLX safety: unconditionally re-verify live read authorization, revision,
      // grantId, expiresAt, and allowedParents via `this.read()` after awaiting MLX outside SQLite.
      if (wasAsync && actor !== "user") {
        requireThat(!input.cursor || this.host.store.provenance.epoch === epochBefore, "stale_cursor");
        const filtered: typeof matches = [];
        const kept: number[] = [];
        const perMatchParents: string[][] = [];
        for (let idx = 0; idx < matches.length; idx++) {
          const m = matches[idx]!;
          let itemParents: string[];
          try {
            const live = this.read(actor, m.ref, filter.roomId, reader, turn, { metadataOnly: field === "attachmentName" });
            if ("messageId" in m && typeof m.messageId === "string" && "revision" in m && typeof m.revision === "number") {
              const src = this.host.sourceMessage(m.messageId);
              if (!src || src.revision !== m.revision) continue;
            }
            itemParents = live.parents;
          } catch {
            continue;
          }
          kept.push(idx);
          perMatchParents.push(itemParents);
          (filtered as unknown[]).push(m);
        }
        matches = filtered;
        keptIndices = kept;
        keptParents = perMatchParents;
      }
      const notice = searchNotice(
        contents,
        files,
        matches.some((m) => "attachmentCount" in m && m.attachmentCount),
      );
      const rankingField = "ranking" in page ? { ranking: page.ranking } : {};
      // Compute exact completeness and scan totals ONCE from full uncompressed coverage sources.
      const policy = computePolicy(manifest?.digest("hex"));
      const coverageStats = summarizeCoverage(coverage, fingerprint([policy, cursor]), limit ?? defaultHistoryLimit);
      // Compact boilerplate coverage entries first if a large workspace's per-room coverage
      // alone would crowd out real search hits under the 14 KiB daemon wire budget.
      const wireCap = HISTORY_PAGE_WIRE_BUDGET_BYTES;
      let responseCoverage: readonly object[] = coverage;
      let coverageSummary: CoverageSourceSummary | undefined;
      let responseScan: CoverageScanSummary | undefined;
      const measureEnvelope = (
        count: number,
        cov: readonly object[],
        covSummary?: CoverageSourceSummary,
        scanSummary?: CoverageScanSummary,
      ) =>
        Buffer.byteLength(
          JSON.stringify({
            matches: matches.slice(0, count),
            nextCursor: PLACEHOLDER_CURSOR,
            ...rankingField,
            notice,
            coverage: cov,
            ...(covSummary ? { sourceSummary: covSummary } : {}),
            ...(scanSummary ? { scan: scanSummary } : {}),
            truncatedByBudget: true,
          }),
          "utf8",
        );
      if (measureEnvelope(matches.length, responseCoverage) > wireCap && coverage.length > 1) {
        responseScan = coverageStats.scan;
        const count = fitDetails(coverageStats.gaps.length, (n) => {
          const page = compactCoverageSources(coverage, coverageStats, n);
          return measureEnvelope(matches.length, page.sources, page.sourceSummary, responseScan) <= wireCap;
        });
        const details = compactCoverageSources(coverage, coverageStats, count);
        responseCoverage = details.sources;
        coverageSummary = details.sourceSummary;
      }
      // Daemon-side wire byte-budget slicing BEFORE `nextCursor` & `reads.excerpts` / `history.record`
      // so MCP never drops items after the cursor already skipped past them.
      let slicedCount = matches.length;
      const hasEntryPrefix = "cursorFromPrefix" in page && "priorKeys" in page && "matchEntryKeys" in page;
      if (hasEntryPrefix && matches.length > 1) {
        while (slicedCount > 1 && measureEnvelope(slicedCount, responseCoverage, coverageSummary, responseScan) > wireCap) {
          slicedCount--;
        }
        if (slicedCount < matches.length) {
          matches = matches.slice(0, slicedCount);
          more = true;
          truncatedByBudget = true;
          if (keptIndices) keptIndices = keptIndices.slice(0, slicedCount);
          if (keptParents) keptParents = keptParents.slice(0, slicedCount);
        }
      }
      let continuation: string | null;
      const cursorParts = input.cursor?.split(".") ?? [];
      if (cursorParts.length === 5) {
        requireThat("windowEnd" in page && page.windowEnd !== undefined, "stale_cursor");
        requireThat(cursorParts[0] === fingerprint([policy, "ranked_window"]), "stale_cursor");
      }
      if ("rankedContinuation" in page && page.rankedContinuation) {
        const rc = page.rankedContinuation as { slotOffset: number; rankIndex: number; windowStart: number; windowHash: string };
        continuation = `${fingerprint([policy, "ranked_window"])}.${rc.slotOffset}.${rc.rankIndex}.${rc.windowStart}.${rc.windowHash}`;
      } else if ("windowEnd" in page && page.windowEnd !== undefined && "windowEndDigest" in page && cursorParts.length === 5) {
        // When a 5-part ranked window finishes emitting all ranked items in that window,
        // advance to the REAL `page.windowEnd` and bind `0..windowEnd-1` prefix digest + semanticRevision.
        continuation = more ? `${fingerprint([policy, "ranked_window"])}.${page.windowEnd}.0.0.${page.windowEndDigest}` : null;
      } else if (hasEntryPrefix && page.cursorFromPrefix) {
        const emittedEntryKeys = keptIndices
          ? keptIndices.map((i) => page.matchEntryKeys[i]!)
          : page.matchEntryKeys.slice(0, slicedCount);
        const totalPrefixCount = page.priorKeys.length + emittedEntryKeys.length;
        // If async MLX post-filter revoked ALL matches on page 1 while `more` is true, never emit `.0`!
        if (wasAsync && actor !== "user" && totalPrefixCount === 0 && more) {
          if (!_retried) return this.searchPrepared(actor, input, reader, turn, opts, true);
          more = false;
          continuation = null;
        } else {
          continuation = page.cursorFromPrefix(policy, [...page.priorKeys, ...emittedEntryKeys], more);
        }
      } else {
        continuation = nextCursor(policy, more);
      }

      const rawMatchParents: string[][] | undefined = "matchParents" in page ? (page.matchParents as string[][]) : undefined;
      const finalParentsPerMatch: string[][] = keptParents
        ? keptParents
        : rawMatchParents
          ? rawMatchParents.slice(0, matches.length)
          : matches.map(() => []);
      const matchRecords: PreparedSearchRecord[] = matches.map((m, idx) => ({
        ref: m.ref,
        parents: finalParentsPerMatch[idx] ?? [],
        ...("messageId" in m && typeof m.messageId === "string" ? { messageId: m.messageId } : {}),
        ...("revision" in m && typeof m.revision === "number" ? { revision: m.revision } : {}),
        ...("attachmentOffset" in m && typeof m.attachmentOffset === "number" ? { attachmentOffset: m.attachmentOffset } : {}),
        ...("attachment" in m && m.attachment && typeof (m.attachment as { version?: unknown }).version === "number"
          ? { attachmentVersion: (m.attachment as { version: number }).version }
          : {}),
      }));

      const resolvedEntryKeys = hasEntryPrefix
        ? keptIndices
          ? keptIndices.map((i) => page.matchEntryKeys[i]!)
          : page.matchEntryKeys.slice(0, matches.length)
        : undefined;
      const resolvedSlotEndIndex =
        "matchSlotEndIndex" in page && Array.isArray(page.matchSlotEndIndex)
          ? keptIndices
            ? keptIndices.map((i) => (page.matchSlotEndIndex as number[])[i]!)
            : (page.matchSlotEndIndex as number[]).slice(0, matches.length)
          : undefined;
      const resolvedRankIndex =
        "matchRankIndex" in page && Array.isArray(page.matchRankIndex)
          ? keptIndices
            ? keptIndices.map((i) => (page.matchRankIndex as number[])[i]!)
            : (page.matchRankIndex as number[]).slice(0, matches.length)
          : undefined;

      const cursorState: PreparedSearchCursorState = {
        policy,
        cursorPartsLength: cursorParts.length,
        more,
        nextCursor: continuation,
        ...("cursorFromPrefix" in page && page.cursorFromPrefix ? { cursorFromPrefix: page.cursorFromPrefix } : {}),
        ...(hasEntryPrefix ? { priorKeys: page.priorKeys, matchEntryKeys: resolvedEntryKeys } : {}),
        ...("slotKeys" in page && Array.isArray(page.slotKeys) ? { slotKeys: page.slotKeys } : {}),
        ...(resolvedSlotEndIndex ? { matchSlotEndIndex: resolvedSlotEndIndex } : {}),
        ...("windowEnd" in page &&
        page.windowEnd !== undefined &&
        "windowHash" in page &&
        "windowEndDigest" in page &&
        resolvedRankIndex
          ? {
              rankedWindow: {
                windowStart: ("windowStart" in page && typeof page.windowStart === "number" ? page.windowStart : 0),
                windowEnd: page.windowEnd as number,
                windowHash: page.windowHash as string,
                windowEndDigest: page.windowEndDigest as string,
                hasMoreSlots: Boolean("hasMoreSlots" in page && page.hasMoreSlots),
                matchRankIndex: resolvedRankIndex,
                ...("rankedContinuation" in page && page.rankedContinuation
                  ? {
                      rankedContinuation: page.rankedContinuation as {
                        slotOffset: number;
                        rankIndex: number;
                        windowStart: number;
                        windowHash: string;
                      },
                    }
                  : {}),
              },
            }
          : {}),
      };

      const prepared: PreparedSearchResult = {
        response: {
          matches,
          nextCursor: continuation,
          ...rankingField,
          ...(truncatedByBudget ? { truncatedByBudget: true as const } : {}),
          notice: searchNotice(
            contents,
            files,
            matches.some((m) => "attachmentCount" in m && m.attachmentCount),
          ),
          coverage: responseCoverage,
          ...(coverageSummary ? { sourceSummary: coverageSummary } : {}),
          ...(responseScan ? { scan: responseScan } : {}),
        },
        meta: {
          wasAsync,
          actor,
          reader,
          turn,
          roomId: filter.roomId,
          files,
          contents,
          epochBefore,
          more,
          truncatedByBudget,
          matchRecords,
          cursorState,
          fullCoverage: coverage,
          coverageStats,
        },
      };

      if (!opts.deferCommit) {
        opts.recheck?.();
        this.commitSearch(prepared);
      }
      return prepared;
    });
  }

  commitSearch(prepared: PreparedSearchResult, keptRecords?: PreparedSearchRecord[], tx?: UnitOfWork) {
    const { actor, reader, turn } = prepared.meta;
    if (actor === "user") return;
    const records = keptRecords ?? prepared.meta.matchRecords;
    const parents = new Set<string>();
    for (const r of records) {
      for (const p of r.parents) parents.add(p);
    }
    const grants = historyGrants(records.map((r) => r.ref));
    if (!grants.size && !parents.size) return;
    const write = (unit: UnitOfWork) => {
      if (parents.size) this.host.inherit(actor, parents, "search", unit);
      if (grants.size) {
        this.host.store.reads.excerpts(unit, actor, this.host.bus.sessions.get(actor)?.bindingEpoch ?? 1, grants);
        if (!reader) this.host.service<WorkService>("work")?.history.record(unit, actor, turn, grants);
      }
    };
    if (tx) write(tx);
    else this.host.store.tx.run(write);
  }

  search(
    actor: string,
    input: Search & { gapCursor?: string },
    reader?: ReaderConnection,
    turn?: TurnOrigin,
    recheck?: () => void,
    _retried = false,
  ) {
    const { gapCursor, ...query } = input;
    const position = gapCursor ? gapPosition(gapCursor, query.limit) : undefined;
    if (position) query.limit = position.limit;
    return thenMap(
      this.searchPrepared(actor, query, reader, turn, { deferCommit: true, recheck }, _retried),
      (prepared) => {
        recheck?.();
        if (position) {
          const { fullCoverage, coverageStats: stats } = prepared.meta;
          const { offset, key } = position;
          requireThat(key === stats.pageKey && offset < stats.gaps.length, "stale_cursor");
          const detailPage = (count: number): PreparedSearchResult["response"] => {
            const page = compactCoverageSources(fullCoverage, stats, count, offset);
            return {
              matches: [], nextCursor: null, coverage: page.sources, sourceSummary: page.sourceSummary,
              ...(stats.scan ? { scan: stats.scan } : {}),
              notice: "Source gaps only. Repeat this search with sourceSummary.gapCursor to see more. Keep the original result cursor.",
            };
          };
          const count = fitDetails(stats.gaps.length - offset, (n) =>
            Buffer.byteLength(JSON.stringify(detailPage(n))) <= HISTORY_PAGE_WIRE_BUDGET_BYTES);
          requireThat(count > 0, "coverage_entry_too_large", 413);
          return detailPage(count);
        }
        this.commitSearch(prepared);
        return prepared.response;
      },
    );
  }

}

export const context: Plugin = {
  name: "context",
  install(host) {
    const ctx = new Context(host);
    host.provide(ctx);
    registerContext(ctx);
    registerAccessHistory(host, ctx);
    const release = host.lineage((ref, actor) => ctx.allowsHistory(ref, actor), "history");
    return () => {
      release();
      ctx.jobs.close();
    };
  },
};
