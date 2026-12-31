import { computeSearchContinuation, type PreparedSearchResult } from "./history-continuation.js";
import { compactCoverageSources, fitDetails, HISTORY_PAGE_WIRE_BUDGET_BYTES, PLACEHOLDER_CURSOR } from "./history-contract.js";
import type { Supply } from "./host.js";
import type { OwnerMemoryEntry } from "./learning/asset-recall.js";
import { excerpt } from "./source-text.js";
import { computeResultsContinuation } from "./work-results.js";
import { type EpisodeEntry } from "./episode-projection.js";
import {
  type GroupStatus,
  type GroupCoverage,
  type AttachmentsCoverage,
  type GroupStates,
  type SearchBranches,
  type UnifiedInput,
  emptyGroupCoverage,
  emptyAttachmentsCoverage,
} from "./unified-contract.js";
import { type LiveSelection } from "./unified-selection.js";

/** Assemble the final envelope and its exact read set together. No writes or host calls. */
export function fitUnifiedPage(
  input: UnifiedInput, isOwner: boolean, hasContext: boolean,
  branches: SearchBranches, states: GroupStates, live: LiveSelection,
) {
  const { msgPrepared, attNamePrepared, attContentPrepared, memBranch, epPrepared, resPrepared } = branches;
  const {
    msgStatus, msgReason, attNameStatus, attNameReason, attContentStatus, attContentReason,
    memStatus, memReason, epStatus, epReason, resStatus, resReason,
  } = states;
  const {
    survivingMsgs, survivingAttName, survivingAttContent, survivingAttachments, survivingEpisodes,
    survivingResults, survivingAgentMems, survivingOwnerMems, memNeedsQuery, liveCanNames, liveCanContent,
  } = live;
  // ── Step 5: Wire-budget fitting (<= 14 KiB) WITH coverage & placeholder cursors ──
  // NEVER truncate a Memory entry's `content` mid-body — pop whole memory entries instead!
  const curMsgs = survivingMsgs.map((x) => ({ ...x.match }));
  const curMsgRecords = survivingMsgs.map((x) => x.record);
  const curMsgOrigIndices = survivingMsgs.map((x) => x.origIdx);

  const curAtts = survivingAttachments.map((x) => x.item);
  const curAttMeta = [...survivingAttachments];

  const curMems: any[] = memBranch?.kind === "agent" ? [...survivingAgentMems] : [...survivingOwnerMems];
  const curEps: EpisodeEntry[] = survivingEpisodes.map((x) => x.ep);
  const curEpKeys: string[] = survivingEpisodes.map((x) => x.key);
  const curRes: any[] = survivingResults.map((x) => x.row);
  const curResOrigIndices: number[] = survivingResults.map((x) => x.origIdx);
  let sourceDetailMode: "full" | number = "full";

  const budgetTrimmed = {
    messages: Boolean(msgPrepared?.meta.truncatedByBudget),
    attachmentsName: Boolean(attNamePrepared?.meta.truncatedByBudget),
    attachmentsContent: Boolean(attContentPrepared?.meta.truncatedByBudget),
    memories: false,
    episodes: Boolean(epPrepared?.meta.truncatedByBudget),
    results: false,
  };

  const computeLongestContiguousPrefix = (presentSet: Set<number>, total: number): number => {
    let k = 0;
    while (k < total && presentSet.has(k)) k++;
    return k;
  };

  const buildCoverage = (usePlaceholders: boolean) => {
    const cursorOrPlaceholder = (real: string | null) =>
      real && usePlaceholders ? PLACEHOLDER_CURSOR : real;

    const historyCoverage = (
      field: "text" | "attachmentName" | "attachmentText",
      prepared: PreparedSearchResult,
      kept: number,
      originalCount: number,
      indices: number[],
      trimmed: boolean,
    ): GroupCoverage => {
      const { fullCoverage, coverageStats, cursorState } = prepared.meta;
      const { hasGaps, scan } = coverageStats;
      const cont = computeSearchContinuation(cursorState, kept, originalCount, indices);
      const ranking = prepared.response.ranking;
      const truncated = cont.more || trimmed || kept < originalCount;
      return {
        status: "ok",
        complete: !truncated && !hasGaps && !ranking?.incomplete,
        truncated,
        ...(trimmed ? { truncatedByBudget: true as const } : {}),
        nextCursor: cursorOrPlaceholder(cont.nextCursor),
        ...(truncated ? { continueWith: { tool: "keelbay_search", args: { field } } } : {}),
        ...(hasGaps ? { gaps: true } : {}),
        ...compactCoverageSources(fullCoverage, coverageStats, sourceDetailMode),
        ...(scan && field === "attachmentText" ? { scan } : {}),
        ...(ranking ? { ranking } : {}),
      };
    };
    const messagesCov = msgStatus === "ok" && msgPrepared
      ? historyCoverage("text", msgPrepared, curMsgs.length, survivingMsgs.length, curMsgOrigIndices, budgetTrimmed.messages)
      : emptyGroupCoverage(msgStatus, msgReason);

    // Attachments coverage (name + content sub-channels)
    let attachmentsCov: AttachmentsCoverage;
    if (input.workId) {
      attachmentsCov = emptyAttachmentsCoverage("inapplicable", "work_scope_not_applicable");
    } else if (!hasContext) {
      attachmentsCov = emptyAttachmentsCoverage("unavailable", "module_unavailable");
    } else {
      const presentName = new Set<number>();
      const presentContent = new Set<number>();
      for (const a of curAttMeta) {
        if (a.namePos !== undefined) presentName.add(a.namePos);
        if (a.contentPos !== undefined) presentContent.add(a.contentPos);
      }

      let nameCov: GroupCoverage;
      if (attNameStatus !== "ok" || !attNamePrepared || !liveCanNames) {
        nameCov = emptyGroupCoverage(
          attNameStatus === "ok" ? "unavailable" : attNameStatus,
          attNameReason ?? "direct_room_required",
        );
      } else {
        const kName = computeLongestContiguousPrefix(presentName, survivingAttName.length);
        nameCov = historyCoverage(
          "attachmentName", attNamePrepared, kName, survivingAttName.length,
          survivingAttName.map((x) => x.origIdx), budgetTrimmed.attachmentsName,
        );
      }

      let contentCov: GroupCoverage;
      if (attContentStatus !== "ok" || !attContentPrepared || !liveCanNames || !liveCanContent) {
        contentCov = emptyGroupCoverage(
          attContentStatus === "ok" ? "unavailable" : attContentStatus,
          attContentReason ?? (!liveCanNames ? "direct_room_required" : "file_access_denied"),
        );
      } else {
        const kContent = computeLongestContiguousPrefix(presentContent, survivingAttContent.length);
        contentCov = historyCoverage(
          "attachmentText", attContentPrepared, kContent, survivingAttContent.length,
          survivingAttContent.map((x) => x.origIdx), budgetTrimmed.attachmentsContent,
        );
      }

      const topStatus: GroupStatus =
        nameCov.status === "ok" || contentCov.status === "ok"
          ? "ok"
          : nameCov.status === "inapplicable" && contentCov.status === "inapplicable"
            ? "inapplicable"
            : "unavailable";
      const topTruncated = nameCov.truncated || contentCov.truncated;
      const topBudgetTrim = Boolean(nameCov.truncatedByBudget || contentCov.truncatedByBudget);
      const topGaps = Boolean(nameCov.gaps || contentCov.gaps);
      const topNextCursor =
        nameCov.nextCursor && !contentCov.nextCursor
          ? nameCov.nextCursor
          : contentCov.nextCursor && !nameCov.nextCursor
            ? contentCov.nextCursor
            : null;
      const topContinueWith =
        nameCov.truncated && !contentCov.truncated
          ? nameCov.continueWith
          : contentCov.truncated && !nameCov.truncated
            ? contentCov.continueWith
            : topTruncated
              ? { tool: "keelbay_search" }
              : undefined;

      attachmentsCov = {
        status: topStatus,
        complete: topStatus === "ok" && nameCov.complete && contentCov.complete,
        truncated: topTruncated,
        ...(topBudgetTrim ? { truncatedByBudget: true as const } : {}),
        nextCursor: topNextCursor,
        ...(topContinueWith ? { continueWith: topContinueWith } : {}),
        ...(topStatus !== "ok" ? { reason: nameCov.reason ?? contentCov.reason } : {}),
        ...(topGaps ? { gaps: true } : {}),
        ...(contentCov.scan ? { scan: contentCov.scan } : {}),
        name: nameCov,
        content: contentCov,
      };
    }

    // Memories coverage
    let memoriesCov: GroupCoverage;
    if (memStatus !== "ok" || !memBranch) {
      memoriesCov = emptyGroupCoverage(memStatus, memReason);
      if (memNeedsQuery) memoriesCov.continueWith = { tool: "keelbay_memory_search" };
    } else if (memBranch.kind === "owner") {
      const truncated =
        memBranch.meta.hasMore || curMems.length < survivingOwnerMems.length || budgetTrimmed.memories;
      const realCursor =
        truncated && curMems.length > 0
          ? memBranch.meta.stamp() + "." + (curMems.at(-1) as OwnerMemoryEntry).version
          : null;
      const ranking = memBranch.response.ranking;
      const rankingIncomplete = Boolean(ranking?.incomplete);
      const continueArgs: Record<string, unknown> = {
        query: input.query,
        ...(input.roomId ? { roomId: input.roomId } : {}),
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.ranked !== undefined ? { ranked: input.ranked } : {}),
        ...(input.substring ? { substring: true } : {}),
      };
      memoriesCov = {
        status: "ok",
        complete: !truncated && !rankingIncomplete,
        truncated,
        ...(budgetTrimmed.memories ? { truncatedByBudget: true as const } : {}),
        nextCursor: cursorOrPlaceholder(realCursor),
        ...(truncated ? { continueWith: { tool: "keelbay_memory_search", args: continueArgs } } : {}),
        ...(ranking ? { ranking } : {}),
      };
    } else {
      const truncated =
        memBranch.meta.hasMore || curMems.length < survivingAgentMems.length || budgetTrimmed.memories;
      const realCursor =
        truncated && curMems.length > 0 ? memBranch.meta.stamp() + "." + (curMems.at(-1) as Supply).version : null;
      const ranking = memBranch.response?.ranking;
      const rankingIncomplete = Boolean(ranking?.incomplete);
      memoriesCov = {
        status: "ok",
        complete: !truncated && !rankingIncomplete,
        truncated,
        ...(budgetTrimmed.memories ? { truncatedByBudget: true as const } : {}),
        nextCursor: cursorOrPlaceholder(realCursor),
        ...(truncated ? { continueWith: { tool: "keelbay_memory_search" } } : {}),
        ...(ranking ? { ranking } : {}),
      };
    }

    // Episodes coverage
    let episodesCov: GroupCoverage;
    if (epStatus !== "ok" || !epPrepared) {
      episodesCov = emptyGroupCoverage(epStatus, epReason);
    } else {
      const trimmedHere = curEps.length < survivingEpisodes.length;
      const truncated = epPrepared.meta.hasMore || trimmedHere || budgetTrimmed.episodes;
      const prefix = [...epPrepared.meta.priorKeys, ...curEpKeys];
      const realCursor =
        truncated && prefix.length > 0
          ? epPrepared.meta.cursorFromPrefix(epPrepared.meta.policy, prefix, true)
          : null;
      const ranking: Record<string, unknown> = {
        engine: epPrepared.meta.engine,
        incomplete: epPrepared.meta.rankingIncomplete,
        ...(epPrepared.meta.semantic ? { semantic: epPrepared.meta.semantic } : {}),
      };
      episodesCov = {
        status: "ok",
        complete: !truncated && !epPrepared.meta.rankingIncomplete,
        truncated,
        ...(budgetTrimmed.episodes ? { truncatedByBudget: true as const } : {}),
        nextCursor: cursorOrPlaceholder(realCursor),
        ...(truncated ? { continueWith: { tool: "keelbay_work_episodes" } } : {}),
        ranking,
      };
    }

    // Results coverage
    let resultsCov: GroupCoverage;
    if (resStatus !== "ok" || !resPrepared) {
      resultsCov = emptyGroupCoverage(resStatus, resReason);
    } else {
      const cont = computeResultsContinuation(
        resPrepared.meta,
        curRes.length,
        survivingResults.length,
        curResOrigIndices,
      );
      const scan = resPrepared.response.coverage as
        | { checked: number; unsupported: number; unavailable: number }
        | undefined;
      const hasGaps = Boolean(scan && (scan.unsupported > 0 || scan.unavailable > 0));
      const ranking = resPrepared.response.ranking;
      const rankingIncomplete = Boolean(ranking?.incomplete);
      const truncated = cont.more || budgetTrimmed.results;
      resultsCov = {
        status: "ok",
        complete: !truncated && !hasGaps && !rankingIncomplete,
        truncated,
        ...(budgetTrimmed.results ? { truncatedByBudget: true as const } : {}),
        nextCursor: cursorOrPlaceholder(cont.nextCursor),
        ...(truncated
          ? { continueWith: { tool: "keelbay_work_results", args: { collection: "deliverables", field: "content" } } }
          : {}),
        ...(hasGaps ? { gaps: true } : {}),
        ...(scan ? { scan } : {}),
        ...(ranking ? { ranking } : {}),
      };
    }

    return {
      messages: messagesCov,
      attachments: attachmentsCov,
      memories: memoriesCov,
      episodes: episodesCov,
      results: resultsCov,
    };
  };

  const currentGroups = () => ({
    messages: curMsgs,
    attachments: curAtts,
    memories: curMems,
    episodes: curEps,
    ...(isOwner ? { results: curRes } : {}),
  });

  let anyBudgetTrim = Object.values(budgetTrimmed).some(Boolean);
  const currentBytes = (usePlaceholders: boolean) =>
    Buffer.byteLength(
      JSON.stringify({
        groups: currentGroups(),
        coverage: buildCoverage(usePlaceholders),
        ...(anyBudgetTrim ? { truncatedByBudget: true } : {}),
      }),
      "utf8",
    );

  const popGroup = (name: "messages" | "attachments" | "memories" | "episodes" | "results") => {
    anyBudgetTrim = true;
    if (name === "messages") {
      curMsgs.pop();
      curMsgRecords.pop();
      curMsgOrigIndices.pop();
      budgetTrimmed.messages = true;
    } else if (name === "attachments") {
      curAtts.pop();
      const removed = curAttMeta.pop();
      if (removed?.namePos !== undefined) budgetTrimmed.attachmentsName = true;
      if (removed?.contentPos !== undefined) budgetTrimmed.attachmentsContent = true;
    } else if (name === "memories") {
      curMems.pop();
      budgetTrimmed.memories = true;
    } else if (name === "episodes") {
      curEps.pop();
      curEpKeys.pop();
      budgetTrimmed.episodes = true;
    } else if (name === "results") {
      curRes.pop();
      curResOrigIndices.pop();
      budgetTrimmed.results = true;
    }
  };

  const groupLengths = (): Array<{ name: "messages" | "attachments" | "memories" | "episodes" | "results"; len: number }> => [
    { name: "messages", len: curMsgs.length },
    { name: "attachments", len: curAtts.length },
    { name: "memories", len: curMems.length },
    { name: "episodes", len: curEps.length },
    ...(isOwner ? [{ name: "results" as const, len: curRes.length }] : []),
  ];

  // Prioritize real hits over source diagnostics, then use the remaining
  // envelope for as many exact gap rows as possible across all groups.
  if (currentBytes(true) > HISTORY_PAGE_WIRE_BUDGET_BYTES) sourceDetailMode = 0;

  // Pass 1: Round-robin pop from the largest group while retaining >= 1 item per non-empty group.
  while (currentBytes(true) > HISTORY_PAGE_WIRE_BUDGET_BYTES) {
    const candidates = groupLengths().filter((g) => g.len > 1);
    if (!candidates.length) break;
    candidates.sort((a, b) => b.len - a.len);
    popGroup(candidates[0]!.name);
  }

  // Pass 2: If still over budget, trim oversized text/phases on non-memory groups ONLY.
  // NEVER truncate a Memory entry's `content` mid-body (or attachment locators)!
  if (currentBytes(true) > HISTORY_PAGE_WIRE_BUDGET_BYTES) {
    for (let i = 0; i < curMsgs.length; i++) {
      const m = curMsgs[i];
      if (m && typeof m.text === "string" && m.text.length > 400) {
        curMsgs[i] = { ...m, text: excerpt(m.text, 400) + "…" };
        budgetTrimmed.messages = true;
        anyBudgetTrim = true;
      }
    }
    for (let i = 0; i < curRes.length; i++) {
      const r = curRes[i];
      if (r && typeof r.excerpt === "string" && r.excerpt.length > 400) {
        curRes[i] = { ...r, excerpt: excerpt(r.excerpt, 400) + "…" };
        budgetTrimmed.results = true;
        anyBudgetTrim = true;
      }
    }
    for (let i = 0; i < curEps.length; i++) {
      const ep = curEps[i]!;
      let copy: EpisodeEntry = ep;
      if (copy.kind === "native_session" && copy.phases.length > 5) {
        copy = { ...copy, phases: copy.phases.slice(-5) };
        budgetTrimmed.episodes = true;
        anyBudgetTrim = true;
      } else if (copy.kind === "work" && copy.stages.length > 3) {
        copy = { ...copy, stages: copy.stages.slice(-3) };
        budgetTrimmed.episodes = true;
        anyBudgetTrim = true;
      }
      if (copy.snippet && copy.snippet.length > 200) {
        copy = { ...copy, snippet: excerpt(copy.snippet, 200) + "…" };
        budgetTrimmed.episodes = true;
        anyBudgetTrim = true;
      }
      curEps[i] = copy;
    }
  }

  // Pass 3: If STILL over budget, pop whole single items from the largest non-empty group by byte size.
  while (currentBytes(true) > HISTORY_PAGE_WIRE_BUDGET_BYTES) {
    const nonEmpty = groupLengths().filter((g) => g.len > 0);
    if (!nonEmpty.length) break;
    const groupsNow = currentGroups();
    nonEmpty.sort(
      (a, b) =>
        Buffer.byteLength(JSON.stringify(groupsNow[b.name]!), "utf8") -
        Buffer.byteLength(JSON.stringify(groupsNow[a.name]!), "utf8"),
    );
    popGroup(nonEmpty[0]!.name);
  }

  // ── Step 6: Compute final REAL coverage & prefix-aligned cursors ──
  if (sourceDetailMode !== "full") {
    const available = Math.max(...[msgPrepared, attNamePrepared, attContentPrepared]
      .map((page) => page?.meta.coverageStats.gaps.length ?? 0));
    sourceDetailMode = fitDetails(available, (n) => {
      sourceDetailMode = n;
      return currentBytes(true) <= HISTORY_PAGE_WIRE_BUDGET_BYTES;
    });
  }
  const finalCoverage = buildCoverage(false);
  return {
    messageReads: curMsgRecords,
    attachmentReads: curAttMeta,
    supplied: memBranch?.kind === "agent" && !memBranch.meta.alreadyCommitted ? (curMems as Supply[]) : [],
    response: {
      groups: currentGroups(),
      coverage: finalCoverage,
      ...(anyBudgetTrim ? { truncatedByBudget: true as const } : {}),
    },
  };
}
