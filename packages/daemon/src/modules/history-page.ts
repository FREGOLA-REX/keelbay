import { defaultHistoryLimit, maxHistoryLimit } from "./history-contract.js";
import type { SemanticChannels } from "./semantic.js";
import { isNaturalLanguageQuery, rankVisibleMaybeAsync, thenMap, type RetrievalIndex, type SearchDocument } from "./retrieval.js";
import { createHash } from "node:crypto";
import { fileNameKey, type Artifact, type AcceptanceState, type NativeEvent } from "@keelbay/core";
import { z } from "zod";
import { parseRankedWindowCursor, searchProgress } from "./search-progress.js";
import type { Scope } from "./catalog.js";
import { id, requireThat, type Host } from "./host.js";
import { excerpt, identifierTerms, matchOffset } from "./source-text.js";
import { fileContentPage } from "./file-content.js";

export const nameField = z.enum(["text", "attachmentName"]).optional().describe(
  "Default text searches messages and native history. Use attachmentName for a room filename, substring=true for a fragment. No file contents, DMs or handoffs in filename search.",
);

export const querySchema = z.strictObject({
  query: z.string().trim().max(512),
  ranked: z.boolean().optional().describe("BM25 over permitted history. Retain all exact identifiers. Inspect ranking.incomplete."),
  field: z
    .enum(["text", "attachmentName", "attachmentText"])
    .optional()
    .describe(
      "Default text searches messages and native history. For room files, use attachmentName with the filename (substring=true for fragments) or attachmentText with a nonempty literal phrase from inside a UTF-8 file. Follow nextCursor even after zero matches. No DMs or handoffs in file search.",
    ),
  substring: z.boolean().optional().describe("Set true to find fragments inside other identifiers, e.g. A17 in A170."),
  roomId: id.optional(),
  source: id.optional(),
  projectId: id.optional(),
  handoffId: id
    .optional()
    .describe("Required for a one-time handoff. Claim it first and use an empty query to see its full selection."),
  forHandoff: z.boolean().optional(),
  limit: z.int().min(1).max(maxHistoryLimit).optional(),
  cursor: id.optional(),
});
export type Search = z.output<typeof querySchema>;
export type Entry = {
  ref: string;
  key: string;
  parents: string[];
  text: string;
  time: string;
  kind: "message" | "native";
  role: "input" | "output";
  phase?: NativeEvent["phase"];
  source: string;
  messageId?: string;
  relatedAcceptance?: AcceptanceState;
  sourceClipped?: true;
  revision?: number;
  attachmentCount?: number;
  // Private receipt for the vault reader. Never put a storage key on the wire.
  original?: Readonly<Artifact>;
  attachmentOffset?: number;
  attachment?: { name: string; version: number; byteSize: number };
};

export const historical = (e: Entry) => !!e.relatedAcceptance && e.relatedAcceptance !== "active";

function nameOffset(name: string, key: string, partial: boolean) {
  const normalized = fileNameKey(name);
  return !key || normalized === key ? 0 : partial ? normalized.indexOf(key) : -1;
}

export function expose(entry: Entry) {
  const { key, parents, original, ...view } = entry;
  return view;
}

// Preserve exact source text and offsets. Only the picker needs clipping hints.
function passage(text: string, at: number, picker = false) {
  const left = Math.max(0, at - 60);
  const right = at + 160;
  return { text: excerpt(text, right, left),
    ...(picker && left > 0 && { clippedStart: true }),
    ...(picker && right < text.length && { clippedEnd: true }) };
}

/** One match per source per round, preserving each source's order. A page
 * boundary must also close suspended SQLite iterators. */
function* interleave<T>(streams: Generator<T, void>[]): Generator<T, void> {
  const pending = new Set(streams);
  try {
    while (pending.size) {
      for (const stream of pending) {
        const next = stream.next();
        if (next.done) pending.delete(stream);
        else yield next.value;
      }
    }
  } finally {
    for (const stream of pending) stream.return();
  }
}

/** Candidate streams have already been scoped by Context. Keep selection
 * coverage, fair source order and paging common to text and filename hits. */
export function historyPage<C extends { source: string; state: string }>(
  input: Search,
  scopes: Scope[],
  describe: (scope: Scope) => C,
  records: (scope: Scope, query: string) => Generator<Entry, void>,
  read?: Host["artifactBytes"],
  channels?: SemanticChannels,
  index?: RetrievalIndex,
  options?: { wireBudgetBytes?: number; recheck?: (entry: Entry) => boolean; verifyPolicy?: string; noticeText?: string },
) {
  const { query, substring = false, cursor, limit = defaultHistoryLimit } = input;
  const byName = input.field === "attachmentName";
  const rankedWindowCursor =
    input.field === "attachmentText" || (input.ranked && byName) ? parseRankedWindowCursor(cursor) : undefined;
  const entryKey = (entry: Entry) => [entry.source, entry.key, entry.attachmentOffset, entry.original?.id];
  const progress = searchProgress<Entry>(rankedWindowCursor?.baseCursor ?? cursor, entryKey);
  const { take, nextCursor } = progress;
  if (input.ranked) requireThat(query && !input.handoffId && !substring && !input.forHandoff, "ranked_query_required", 422);
  const autoRanked =
    input.ranked === undefined &&
    !input.handoffId &&
    !substring &&
    !input.forHandoff &&
    (!input.field || input.field === "text") &&
    isNaturalLanguageQuery(query, !!channels && !channels.unavailable);
  const useRanked = Boolean(input.ranked || autoRanked);
  if (useRanked && (!input.field || input.field === "text")) {
    // supply-check: Bound in-memory ranked scanning so 100k+ rooms never materialize unbounded rows.
    const MAX_RANK_DOCS = 2000;
    const MAX_RANK_CHARS = 512 * 1024;
    const docs: SearchDocument<Entry>[] = [];
    const seen = new Map<string, number>();
    let rankChars = 0;
    let rankCapHit = false;
    // Prioritize grant-backed scopes ahead of direct-room scopes in the ranked pool so explicit
    // grants always bind provenance/revocation even under MAX_RANK_DOCS caps.
    const rankedScopes = [...scopes.filter((s) => s.grantId), ...scopes.filter((s) => !s.grantId)];
    for (const entry of interleave(rankedScopes.map((s) => records(s, "")))) {
      const key = JSON.stringify([entry.source, entry.key]);
      // Filter historical & clipped entries consistently for BOTH explicit `ranked: true` AND implicit `autoRanked`.
      if (historical(entry) || entry.sourceClipped) continue;
      const existingIdx = seen.get(key);
      if (existingIdx !== undefined) {
        if (!docs[existingIdx]!.value.ref.split(".")[1] && entry.ref.split(".")[1]) {
          docs[existingIdx] = { key, value: entry, text: entry.text };
        }
        continue;
      }
      if (docs.length >= MAX_RANK_DOCS || (docs.length > 0 && rankChars + entry.text.length > MAX_RANK_CHARS)) {
        rankCapHit = true;
        break;
      }
      seen.set(key, docs.length);
      rankChars += entry.text.length;
      docs.push({ key, value: entry, text: entry.text });
    }
    const coverage = scopes.map(describe);
    return thenMap(rankVisibleMaybeAsync(docs, query, channels, { index }), ({ hits, ...ranking }) => {
      const parents = new Set<string>();
      const matches = [];
      const priorKeys: unknown[] = [];
      const matchEntryKeys: unknown[] = [];
      const matchParents: string[][] = [];
      let more = false;
      for (const { value: entry, offset, startByte, reason } of hits) {
        if (!take(entry)) {
          priorKeys.push(entryKey(entry));
          continue;
        }
        if (matches.length >= limit) {
          more = true;
          break;
        }
        for (const parent of entry.parents) parents.add(parent);
        matchEntryKeys.push(entryKey(entry));
        matchParents.push(entry.parents);
        matches.push({ ...expose(entry), ...passage(entry.text, offset), startByte, reason });
      }
      return {
        matches,
        nextCursor,
        cursorFromPrefix: progress.cursorFromPrefix,
        priorKeys,
        matchEntryKeys,
        matchParents,
        parents,
        coverage,
        more,
        manifest: undefined,
        ranking: { ...ranking, ...(rankCapHit ? { incomplete: true } : {}) },
      };
    });
  }
  if (input.field === "attachmentText" || (useRanked && byName)) {
    requireThat(read, "file_access_unavailable");
    // Literal mode MUST reject 5-part `ranked_window` cursors!
    if (!useRanked && cursor) {
      requireThat(cursor.split(".").length !== 5, "stale_cursor");
    }
    const streams = scopes.map((scope) => records(scope, ""));
    return thenMap(
      fileContentPage(
        interleave(streams),
        scopes.map((s) => s.source),
        query,
        substring,
        limit,
        take,
        read,
        useRanked
          ? {
              channels,
              byName,
              index,
              windowCursor: rankedWindowCursor,
              wireBudgetBytes: options?.wireBudgetBytes,
              recheck: options?.recheck,
              priorPrefixDigest: () => progress.snapshot().previous,
              verifyBaseCursor:
                options?.verifyPolicy && cursor && cursor.split(".").length === 2
                  ? () => progress.verifyPrefix(options.verifyPolicy!)
                  : undefined,
              semanticRevision: channels?.revision,
              noticeText: options?.noticeText,
            }
          : undefined,
        options?.wireBudgetBytes,
        progress.isPastSkip,
        options?.noticeText,
        entryKey,
      ),
      (page) => ({ ...page, nextCursor, cursorFromPrefix: progress.cursorFromPrefix, manifest: undefined }),
    );
  }
  const matches = [];
  const parents = new Set<string>();
  const seen = new Map<string, boolean>();
  // A named fixed handoff has one manifest per source. Check each
  // exact scope even after filling the page, without widening the grant.
  const fixed = !!input.handoffId && !!scopes[0]?.keys;
  const manifest = fixed ? createHash("sha256") : undefined;
  const coverage = scopes.map((s) => ({
    ...describe(s),
    ...(fixed ? { selected: s.keys!.length, available: 0, historical: 0, clipped: 0 } : {}),
  }));
  const q = byName ? fileNameKey(query) : query.toLowerCase();
  const exact = !substring && identifierTerms(q) !== undefined;
  type Hit = { entry: Entry; at: number };
  const route = function* (records: Generator<Entry, void>, index: number): Generator<Hit, void> {
    for (const entry of records) {
      if (byName && !entry.attachment) continue;
      if (manifest) {
        const page = coverage[index]!;
        page.available!++;
        if (historical(entry)) page.historical!++;
        if (entry.sourceClipped) page.clipped!++;
        manifest.update(JSON.stringify([index, entry.key, entry.relatedAcceptance, entry.sourceClipped]));
      }
      // Count all readable selections, then match before deduplication and paging.
      const at = entry.attachment ? nameOffset(entry.attachment.name, q, substring) : matchOffset(entry.text, q, exact);
      if (at < 0) continue;
      const id = JSON.stringify([entry.source, entry.key, entry.attachmentOffset]);
      const hasGrant = Boolean(entry.ref.split(".")[1]);
      const prevGrant = seen.get(id);
      if (prevGrant !== undefined && (prevGrant || !hasGrant)) continue;
      seen.set(id, hasGrant);
      yield { entry, at };
    }
  };
  const bySource = new Map<string, Generator<Hit, void>[]>();
  for (const [index, scope] of scopes.entries()) {
    const routes = bySource.get(scope.source) ?? [];
    routes.push(route(records(scope, manifest ? "" : query), index));
    bySource.set(scope.source, routes);
  }
  const priorKeys: unknown[] = [];
  const matchEntryKeys: unknown[] = [];
  const matchParents: string[][] = [];
  const emittedById = new Map<string, number>();
  const skippedIds = new Set<string>();
  let more = false;
  for (const { entry, at } of interleave(
    Array.from(bySource.values(), (routes) => (routes.length === 1 ? routes[0]! : interleave(routes))),
  )) {
    const dedupId = JSON.stringify([entry.source, entry.key, entry.attachmentOffset]);
    const existingMatchIdx = emittedById.get(dedupId);
    if (existingMatchIdx !== undefined) {
      for (const id of entry.parents) parents.add(id);
      matchEntryKeys[existingMatchIdx] = entryKey(entry);
      matchParents[existingMatchIdx] = entry.parents;
      const { text, ...hit } = expose(entry);
      matches[existingMatchIdx] = entry.attachment ? hit : { ...hit, ...passage(text, at, input.forHandoff) };
      continue;
    }
    if (skippedIds.has(dedupId)) continue;
    if (!take(entry)) {
      skippedIds.add(dedupId);
      priorKeys.push(entryKey(entry));
      continue;
    }
    if (matches.length >= limit) {
      more = true;
      if (manifest) continue;
      break;
    }
    for (const id of entry.parents) parents.add(id);
    emittedById.set(dedupId, matches.length);
    matchEntryKeys.push(entryKey(entry));
    matchParents.push(entry.parents);
    const { text, ...hit } = expose(entry);
    matches.push(entry.attachment ? hit : { ...hit, ...passage(text, at, input.forHandoff) });
  }
  return {
    nextCursor,
    cursorFromPrefix: progress.cursorFromPrefix,
    priorKeys,
    matchEntryKeys,
    matchParents,
    matches,
    parents,
    coverage,
    manifest,
    more,
  };
}
