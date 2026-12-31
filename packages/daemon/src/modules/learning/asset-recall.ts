/**
 * Adaptive memory & practice recall (`learning/asset-recall.ts`).
 *
 * Security & budget invariants:
 * - Single authoritative `matchesSupplyScope` & `userCardAllowed` gates enforce `personal_team` vs
 *   `shared_boundary` privacy isolation consistently across sync and async recall paths.
 * - Shares canonical `METHOD_PLANNING_BUDGET` (`9 KiB`) with `ContextCompiler` and strips
 *   `method.excludes` from searchable text so negative exclusion phrases never cause false recall.
 * - Oversized first-hit memories/skills attach `requiredOriginal` + `readWith: "keelbay_read"`
 *   instead of silently dropping content past the Daemon/MCP byte budget.
 */
import type { z } from "zod";
import { fingerprint } from "../catalog.js";
import { METHOD_PLANNING_BUDGET, PINNED_STANDING_BYTES, PINNED_STANDING_MAX } from "../context-compiler.js";
import { skillAttribution } from "../host-contract.js";
import {
  authority,
  exactRecall,
  pinnedOverflow,
  relevanceScore,
  requiredOriginal,
  requireThat,
  standingPinned,
  type Host,
  type Supply,
  type SupplyScope,
  type TurnOrigin,
} from "../host.js";
import {
  constraints,
  isNaturalLanguageQuery,
  isPromiseLike,
  rankVisibleMaybeAsync,
  relevant,
  thenMap,
} from "../retrieval.js";
import { localChannels } from "../semantic.js";
import { identifierIndex, matchRange, originalDigest, originalPage } from "../source-text.js";
import type { WorkService } from "../work.js";
import type { Asset, AssetVersion, memoryQuery, MethodRequires, recallScope } from "./asset-contract.js";
import type { Mode } from "./background.js";
import { matchesMemoryTopic, memorySearch } from "./memory.js";
import { practiceOf } from "./practice.js";
import type { Registry } from "./registry.js";
import { GUIDANCE_YIELD_RULE } from "./replay-verdict.js";

export { skillAttribution };

const skillInlineMax = 2400;
const lookupResponseBudget = 14 * 1024;
const skillMalformedFallbackChars = 1000;
const AUTO_RERANK_MIN = 0.10;
const AUTO_VECTOR_MIN = 0.12;
const SKILL_RULE_IDS_SOFT_CAP = 1536;
const SKILL_NATIVE_PAGE_BYTES = 5600;
const isPractice = (kind: string) => kind === "skill" || kind === "playbook";

function isStandingPinnedMemory(v: AssetVersion): boolean {
  if (v.kind === "usercard") return true;
  return (v.kind === "pitfall" || v.kind === "decision") && !v.partialQuote &&
    constraints(v.topic.toLowerCase()).length === 0;
}

function canonicalPracticeText(v: AssetVersion): string {
  const method = practiceOf(v);
  return method ? JSON.stringify(method) : v.content;
}

function searchableAssetText(v: AssetVersion): string {
  if (v.mode === "individual" && isPractice(v.kind)) {
    const method = practiceOf(v);
    if (method) return `${method.applies}\n${method.instructions}`;
  }
  if (v.kind === "method") {
    try {
      const parsed = JSON.parse(v.content);
      if (parsed && typeof parsed === "object" && typeof parsed.instructions === "string") {
        return `${typeof parsed.applies === "string" ? parsed.applies : ""}\n${parsed.instructions}`.trim();
      }
    } catch { /* plain-text fallback */ }
  }
  return v.content;
}

function attachRequiredOriginal(supply: Supply, ref: string, fullText: string, content: string): Supply {
  const digest = originalDigest(fullText);
  const origMeta = { ref, handle: ref, hash: digest.hash, total: digest.total };
  const { sourceCount: _sc, ...base } = supply;
  void _sc;
  return {
    ...base,
    [requiredOriginal]: origMeta,
    requiredOriginal: origMeta,
    content,
    readWith: "keelbay_read",
    refs: [ref],
  };
}

function compactPractice(supply: Supply, v?: AssetVersion): Supply {
  if (!isPractice(supply.kind)) return supply;
  const fullText = v ? canonicalPracticeText(v) : supply.content;
  const fullBytes = Buffer.byteLength(fullText, "utf8");
  const readRef = "skill:" + supply.version;
  try {
    const parsed = JSON.parse(supply.content);
    if (!parsed || typeof parsed !== "object" || fullBytes <= skillInlineMax) return supply;
    const referenceTitles = Array.isArray(parsed.references)
      ? parsed.references.map((r: { title?: string }) => r?.title).filter((t: unknown): t is string => typeof t === "string")
      : [];
    const ruleIds = Array.isArray(parsed.rules)
      ? parsed.rules.map((r: { id?: string }) => r?.id).filter((t: unknown): t is string => typeof t === "string")
      : [];
    let keptRuleIds = ruleIds;
    let summaryObj: Record<string, unknown> = {
      disclosureMode: "summary", readComplete: false, readRef, totalBytes: fullBytes,
      ...(typeof parsed.name === "string" ? { name: parsed.name } : {}),
      ...(typeof parsed.applies === "string" ? { applies: parsed.applies } : {}),
      ...(typeof parsed.excludes === "string" ? { excludes: parsed.excludes } : {}),
      ...(keptRuleIds.length ? { ruleIds: keptRuleIds } : {}),
      ...(referenceTitles.length ? { referenceTitles } : {}),
    };
    while (keptRuleIds.length > 0 && Buffer.byteLength(JSON.stringify(summaryObj), "utf8") > SKILL_RULE_IDS_SOFT_CAP) {
      keptRuleIds = keptRuleIds.slice(0, -1);
      summaryObj = { ...summaryObj, ruleIds: keptRuleIds, ruleIdsTruncated: true, ruleCount: ruleIds.length };
    }
    return attachRequiredOriginal(supply, readRef, fullText, JSON.stringify(summaryObj));
  } catch {
    return attachRequiredOriginal(
      supply, readRef, fullText,
      `${supply.content.slice(
        0,
        skillMalformedFallbackChars,
      )}\n… [summary only; call keelbay_read({ ref: "${readRef}" }) for full skill]`,
    );
  }
}

export function trimSupplyToBudget(item: Supply, mode: "memory" | "individual", budgetBytes: number): Supply {
  if (typeof item.content !== "string") return item;
  const rawContent = item.content;
  const readRef = (mode === "individual" ? "skill:" : "memory:") + item.version;
  const suffix = `\n… [trimmed to Daemon/MCP byte budget; call keelbay_read({ ref: "${readRef}" })]`;
  let base = attachRequiredOriginal(item, readRef, rawContent, "");
  const safeCut = (idx: number) => (idx > 0 && idx < rawContent.length && rawContent.charCodeAt(idx - 1) >= 0xd800 &&
    rawContent.charCodeAt(idx - 1) <= 0xdbff
    ? idx - 1
    : idx);
  const measure = (obj: Supply) => Buffer.byteLength(JSON.stringify(obj), "utf8");
  let lo = 0;
  let hi = rawContent.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (measure({ ...base, content: rawContent.slice(0, safeCut(mid)) + suffix }) <= budgetBytes)
      lo = mid;
    else hi = mid - 1;
  }
  let trimmed: Supply = { ...base, content: rawContent.slice(0, safeCut(lo)) + suffix };
  // Enforce the byte cap even when `lo === 0` because auxiliary metadata + suffix exceed `budgetBytes`.
  if (measure(trimmed) > budgetBytes && base.compareWith?.length) {
    const { compareWith: _cw, ...withoutCompare } = base;
    void _cw;
    base = withoutCompare;
    trimmed = { ...base, content: suffix };
  }
  if (measure(trimmed) > budgetBytes) {
    let slo = 0;
    let shi = suffix.length;
    while (slo < shi) {
      const smid = (slo + shi + 1) >> 1;
      if (measure({ ...base, content: suffix.slice(0, smid) }) <= budgetBytes) slo = smid;
      else shi = smid - 1;
    }
    trimmed = { ...base, content: suffix.slice(0, slo) };
  }
  return trimmed;
}

export function inScope(
  v: AssetVersion,
  s: Pick<SupplyScope, "roomId" | "projectId"> & { actor?: string; allowPortableSession?: boolean },
) {
  switch (v.scope.kind) {
    case "room": return v.scope.id === s.roomId;
    case "project": return v.scope.id === s.projectId;
    case "session":
      if (s.roomId || s.projectId) return false;
      if (s.actor && !s.allowPortableSession) return v.scope.id === s.actor;
      return true;
    case "workspace": return true;
  }
}

export function memoryTopics(versions: Iterable<AssetVersion>) {
  const buckets = new Map<string, AssetVersion[]>();
  for (const v of versions) {
    const key = v.topic.toLowerCase();
    const bucket = buckets.get(key);
    if (bucket) bucket.push(v);
    else buckets.set(key, [v]);
  }
  return buckets;
}

export function peers(
  v: AssetVersion,
  topics: ReturnType<typeof memoryTopics>,
  allowed?: (other: AssetVersion) => boolean,
) {
  return (topics.get(v.topic.toLowerCase()) ?? [])
    .filter((other) =>
      other.assetId !== v.assetId && other.content !== v.content &&
      (other.scope.kind === "workspace") !== (v.scope.kind === "workspace") &&
      (allowed ? allowed(other) : other.readers.some((r) => v.readers.some((t) => t.id === r.id))),
    )
    .map((other) => other.id)
    .sort();
}

export type OwnerMemoryEntry = {
  version: string;
  kind: string;
  topic: string;
  scope: AssetVersion["scope"];
  content: string;
  reason?: string
};
export type PreparedOwnerMemoryMeta = {
  entries: OwnerMemoryEntry[];
  stamp: () => string;
  hasMore: boolean;
  wasAsync: boolean;
  filter: { roomId?: string; projectId?: string; version?: string }
};
export type PreparedLookupMeta = {
  mode: "memory" | "individual";
  scope: SupplyScope;
  entries: Supply[];
  stamp: () => string;
  hasMore: boolean;
  via: "individual_assets" | "memory_search";
  alreadyCommitted?: boolean;
  wasAsync: boolean
};
export type PreparedLookupResult<R = any> = { response: R; meta: PreparedLookupMeta };

export class AssetRecall {
  constructor(private readonly registry: Registry, private readonly assets: ReadonlyMap<string, Asset>) {}

  lookupScope(actor: string, input: z.output<typeof recallScope>, query = "", origin?: TurnOrigin): SupplyScope {
    const { roomId, projectId, workId, attemptId } = input;
    requireThat(!roomId || !projectId, "ambiguous_scope", 422);
    const source = origin && this.registry.host.turnSource(actor, origin);
    if (origin?.assignment)
      requireThat(workId && attemptId === origin.assignment, "turn_assignment_required", 403);
    if (!workId && !attemptId) {
      const implicit = !projectId && source && source.conversationId !== "dm_" + actor
        ? source.conversationId
        : undefined;
      return {
        actor,
        roomId: roomId ?? implicit,
        projectId,
        query,
        agentPin: origin ? (origin.agentPin ?? null) : undefined,
      };
    }
    requireThat(workId && attemptId && !projectId, "work_scope_required", 422);
    const work = this.registry.host.service<WorkService>("work");
    requireThat(work, "module_unavailable");
    const scope = work.resourceScope(actor, workId, attemptId);
    requireThat(!roomId || roomId === scope.roomId, "wrong_room", 403);
    return { ...scope, actor, query };
  }

  isMultiMemberRoom(roomId: string | undefined): boolean {
    if (!roomId) return false;
    return this.registry.host.bus.memberships.filter((m) => {
      if (m.conversationId !== roomId || m.leftAt || m.participantId === "user") return false;
      const sid = this.registry.host.bus.participants.get(m.participantId)?.sessionId;
      const s = sid ? this.registry.host.bus.sessions.get(sid) : undefined;
      return Boolean(s && !s.archivedAt && !this.registry.host.isExternalReaderSession(s));
    }).length > 1;
  }

  isPersonalTeamRoom(roomId: string | undefined): boolean {
    return this.registry.host.roomTrustTopology(roomId) === "personal_team";
  }

  matchesSupplyScope(
    v: AssetVersion,
    scope: Pick<SupplyScope, "actor" | "roomId" | "projectId">,
    allowPortableSession = false,
  ): boolean {
    if (inScope(v, { ...scope, allowPortableSession })) return true;
    return v.kind === "usercard" && v.scope.kind === "session" && v.scope.id === scope.actor &&
      Boolean(scope.roomId && !scope.projectId && this.isPersonalTeamRoom(scope.roomId));
  }

  private isOwnerControlledSession(sessionId: string): boolean {
    if (sessionId === "user") return true;
    const s = this.registry.host.bus.sessions.get(sessionId);
    return Boolean(s && !s.archivedAt && !this.registry.host.isExternalReaderSession(s));
  }

  userCardAllowed(v: AssetVersion, scope: SupplyScope): boolean {
    if (v.kind !== "usercard") return true;
    if (scope.planning || scope.projectId || v.scope.kind === "project") return false;
    // Fail-closed across room, 1-on-1, session, and workspace scopes whenever any actor, reader,
    // recipient, or target room involves an external reader session (`a11y-check-SEAT-READER-BYPASS`).
    if (!this.isOwnerControlledSession(scope.actor)) return false;
    if (!v.readers.length || !v.readers.every((rd) => this.isOwnerControlledSession(rd.id))) return false;
    if (scope.recipients && [...scope.recipients].some((r) => r !== "user" && !this.isOwnerControlledSession(r)))
      return false;
    if (scope.roomId && this.registry.host.hasActiveExternalReader(scope.roomId)) return false;
    if (v.scope.kind === "room" && v.scope.id && this.registry.host.hasActiveExternalReader(v.scope.id)) return false;

    if (scope.roomId && this.isPersonalTeamRoom(scope.roomId)) {
      if (v.scope.kind === "workspace") return false;
      if (!this.registry.host.member(scope.roomId, scope.actor)) return false;
      if (scope.recipients &&
        [...scope.recipients].some((r) => r !== "user" && !this.registry.host.member(scope.roomId!, r)))
        return false;
      if (scope.workId &&
        this.registry.host.store.records<{ project?: { id: string } }>("work").get(scope.workId)?.project)
        return false;
      if (v.scope.kind === "room")
        return v.scope.id === scope.roomId &&
          (v.readers.some((rd) => rd.id === scope.actor) ||
            this.registry.canRead(v, scope.actor, { roomId: scope.roomId }));
      if (v.scope.kind === "session") {
        if (v.scope.id !== scope.actor || !v.readers.some((rd) => rd.id === scope.actor)) return false;
        return !(scope.attemptId && scope.recipients &&
          [...scope.recipients].some((r) => r !== "user" && r !== scope.actor));
      }
      return false;
    }

    if (v.readers.length !== 1 || v.readers[0]!.id !== scope.actor) return false;
    if (scope.recipients && [...scope.recipients].some((r) => r !== "user" && r !== scope.actor)) return false;
    if (v.scope.kind === "workspace") return !(scope.roomId || scope.projectId || scope.workId || scope.attemptId);
    if (v.scope.kind === "session" && (scope.roomId || scope.projectId || scope.attemptId)) return false;
    return !(this.isMultiMemberRoom(scope.roomId) || (v.scope.kind === "room" && this.isMultiMemberRoom(v.scope.id)));
  }

  private *eligible(
    mode: Mode,
    scope: SupplyScope,
    { automatic, version, substring }: { automatic?: boolean; version?: string; substring?: boolean } = {},
  ) {
    if (!this.registry.runtime.enabled(mode)) return;
    const mounts = this.registry.agentHistory.candidates(scope.actor, scope.agentPin, mode);
    if (!mounts) return;
    const visible: AssetVersion[] = [];
    const q = scope.query.trim().toLowerCase();
    const search = mode === "memory" && !automatic && !substring ? memorySearch(q) : undefined;
    const matches = search?.matches ?? ((text: string) => text.includes(q));
    const ranked: { value: AssetVersion; priority: number; sourceHit?: Supply["sourceHit"] }[] = [];
    const allowed = (v: AssetVersion) => {
      const mount = mounts.get(v.assetId);
      if (v.kind === "method" && (!scope.planning || !v.requires ||
        !v.requires.roles.every((role) => scope.planning!.roles.has(role)) ||
        !v.requires.tools.every((tool) => scope.planning!.tools.has(tool)) ||
        !v.requires.evidence.every((eid) => this.registry.host.allowedParents(
          scope.actor,
          [eid],
          scope.roomId,
        )))) return false;
      return (mount ? mount.valid() : this.registry.usable(v)) &&
        this.registry.host.canSupplyResource(scope, mount?.authority ?? v.id);
    };

    for (const a of this.assets.values()) {
      if (a.mode !== mode) continue;
      const mount = mounts.get(a.id);
      const v = mount?.value ?? this.registry.current(a);
      if (!v || (!mount && !this.registry.canRead(v, scope.actor, scope)) || !this.matchesSupplyScope(v, scope, Boolean(mount)) ||
        !this.userCardAllowed(v, scope))
        continue;
      if (v.kind === "method" && !scope.planning) continue;
      if (mode === "memory") visible.push(v);
      if (version && version !== v.id) continue;
      const topic = v.topic.toLowerCase();
      let priority = 0;
      if (automatic) {
        if (v.kind === "method") continue;
        if (v.kind === "playbook" || v.kind === "usercard") priority = Infinity;
        else if (mode === "memory" && isStandingPinnedMemory(v))
          priority = v.kind === "pitfall" ? 1_000_000 : 900_000;
        else if (topic && (mode === "memory" ? matchesMemoryTopic(q, topic) : q.includes(topic)))
          priority = topic.length;
        else continue;
      }
      else if (q) {
        if (topic === q) priority = 3;
        else if (matches(topic)) priority = topic.startsWith(q) ? 2 : 1;
        else if (matches(searchableAssetText(v).toLowerCase())) priority = 0;
        else if (!version && search?.topicHint && matchesMemoryTopic(topic, search.topicHint)) priority = -1;
        else if (mode === "memory" && v.partialQuote && allowed(v)) {
          const source = (mount?.grants ?? v.grants).map((gid) => this.registry.source(gid)).find((s) => s.actor === scope.actor) ??
            (!mount ? this.registry.inheritedOriginalRefs(v, scope.actor, scope)[0]?.source : undefined);
          const match = source ? matchRange(source.record.text, q, !!search) : undefined;
          if (!source || !match) continue;
          const original = source.record.text;
          const start = Buffer.byteLength(original.slice(0, match.start));
          ranked.push({
            value: v,
            priority: 0,
            sourceHit: {
              hash: originalDigest(original).hash,
              start,
              end: start + Buffer.byteLength(original.slice(match.start, match.end)),
              offset: match.start,
            },
          });
          continue;
        } else continue;
      }
      ranked.push({ value: v, priority });
    }

    ranked.sort((
      a,
      b,
    ) => b.priority - a.priority || (a.value.id < b.value.id ? -1 : a.value.id > b.value.id ? 1 : 0));
    let topics: ReturnType<typeof memoryTopics> | undefined, phraseHit = false;
    for (const { value, priority, sourceHit } of ranked) {
      if (priority < 0 && phraseHit) break;
      if (!allowed(value)) continue;
      if (priority >= 0) phraseHit = true;
      yield {
        id: value.id, kind: value.kind, byIdentifier: priority < 0,
        original: () => {
          if (!value.partialQuote) return;
          const mount = mounts.get(value.assetId);
          const grant = (mount?.grants ?? value.grants).find((g) => this.registry.source(g).actor === scope.actor);
          if (grant) return this.registry.source(grant).record.text;
          if (mode === "memory" && !mount)
            return this.registry.inheritedOriginalRefs(value, scope.actor, scope)[0]?.source.record.text;
        },
        open: () => {
          if (mode === "memory") topics ??= memoryTopics(visible);
          const supply = this.supply(
            value,
            scope,
            topics ? peers(value, topics, allowed) : undefined,
            mounts.get(value.assetId),
          );
          return sourceHit ? { ...supply, sourceHit } : supply;
        },
      };
    }
  }

  private supply(
    v: AssetVersion,
    scope: SupplyScope,
    compareWith?: string[],
    mount?: { grants: string[]; authority: string },
  ): Supply {
    const rawSources = this.registry.liveGrants(
      v,
      mount?.grants,
    ).map((g) => this.registry.source(g)).filter((s) => s.actor === scope.actor)
      .sort((a, b) => a.record.time.localeCompare(b.record.time) || a.origin.localeCompare(b.origin));
    const sources = v.promotedFrom ? rawSources.filter((s) => !scope.roomId || s.source === scope.roomId) : rawSources;
    const inheritedRefs = !sources.length && v.mode === "memory" && !mount
      ? this.registry.inheritedOriginalRefs(v, scope.actor, scope)
      : [];
    let original;
    if ((v.partialQuote || scope.requiredResources?.includes(v.id)) && scope.attemptId) {
      if (sources[0]) {
        requireThat(v.support.length === 1 && sources[0].origin === v.support[0], "learning_source_unavailable");
        original = this.registry.context.workOriginal(sources[0].record, scope.attemptId, v.id);
      }
      else {
        const inherited = inheritedRefs.find((x) => v.support.length === 1 && x.source.origin === v.support[0]);
        requireThat(inherited, "learning_source_unavailable");
        original = this.registry.context.workOriginal(
          this.registry.context.read(scope.actor, inherited.ref),
          scope.attemptId,
          v.id,
        );
      }
    }
    return {
      ...(mount ? { [authority]: mount.authority } : {}),
      ...(original ? { [requiredOriginal]: original } : {}),
      version: v.id, module: v.mode, kind: v.kind, topic: v.topic, content: v.content,
      ...(v.requires ? { requires: v.requires } : {}),
      ...(v.partialQuote ? { partialQuote: v.partialQuote } : {}),
      hash: v.hash,
      ...(v.mode === "memory"
        ? {
          appliesTo: v.scope.kind,
          adoption: (v.admission === "auto" ? "auto" : "owner_approved") as "auto" | "owner_approved",
        }
        : {}),
      ...(compareWith?.length ? { compareWith } : {}),
      readWith: "keelbay_read",
      refs: original
        ? [original.handle]
        : sources.length ? sources.map((s) => s.record.ref) : inheritedRefs.map((x) => x.ref),
    };
  }

  required(scope: SupplyScope) {
    return [...new Set(scope.requiredResources)].map((version) => {
      const item = this.eligible("memory", { ...scope, query: "" }, { version }).next().value?.open();
      requireThat(
        item && this.registry.version(version)?.support.length === 1 && item.refs.length > 0,
        "required_resource_unavailable",
        403,
      );
      return item;
    });
  }

  automatic(mode: Mode, scope: SupplyScope, limit: number): Supply[] | Promise<Supply[]> {
    const items = [...this.eligible(mode, scope, { automatic: true })];
    const qLower = scope.query.trim().toLowerCase();
    const isExactTopicMatch = (v: AssetVersion) => Boolean(qLower && v.topic &&
      (mode === "memory" ? matchesMemoryTopic(qLower, v.topic.toLowerCase()) : qLower.includes(v.topic.toLowerCase())));
    const order = (kind: string) => (kind === "playbook" || kind === "usercard"
      ? 0
      : kind === "pitfall" ? 1 : kind === "decision" ? 2 : 3);
    const sorted = items.sort((a, b) => {
      const va = this.registry.version(a.id)!;
      const vb = this.registry.version(b.id)!;
      return order(a.kind) - order(b.kind) || Number(isExactTopicMatch(vb)) - Number(isExactTopicMatch(va)) ||
        vb.createdAt.localeCompare(va.createdAt);
    });

    const selected: { item: (typeof items)[number]; score?: number; exact?: true; standing?: true }[] = [];
    const standingCandidates: (typeof items)[number][] = [];
    for (const item of sorted) {
      const v = this.registry.version(item.id)!;
      if (mode === "memory" && (item.kind === "pitfall" || item.kind === "decision") && isStandingPinnedMemory(v)) {
        if (isExactTopicMatch(v)) {
          selected.push({ item, exact: true });
          continue;
        }
        // dag-ui: Defer standing-pinned vs overflow slotting until AFTER per-turn query relevance scoring,
        // so query-matched room decisions are never evicted to `more` by unrelated newer standing decisions!
        standingCandidates.push(item);
      }
      else if (selected.length < limit) {
        selected.push({ item, ...(isExactTopicMatch(v) ? { exact: true as const } : {}) });
      }
    }

    const finalize = (
      recalledHits: { item: (typeof items)[number]; score: number; exact?: boolean }[],
      wasAsync: boolean,
    ): Supply[] => {
      const reverify = (id: string) => (!wasAsync ? true : this.verifyLiveSupply(mode, scope, { version: id }, false));
      const out: Supply[] = [];
      const emittedIds = new Set<string>();
      for (const entry of selected) {
        if (!reverify(entry.item.id)) continue;
        emittedIds.add(entry.item.id);
        const opened = compactPractice(entry.item.open(), this.registry.version(entry.item.id));
        if (entry.exact) opened[exactRecall] = true;
        if (entry.standing) opened[standingPinned] = true;
        if (entry.score !== undefined) opened[relevanceScore] = entry.score;
        out.push(opened);
      }
      for (const hit of recalledHits) {
        if (emittedIds.has(hit.item.id) || out.length >= limit || !reverify(hit.item.id)) continue;
        emittedIds.add(hit.item.id);
        const opened = compactPractice(hit.item.open(), this.registry.version(hit.item.id));
        if (hit.exact) opened[exactRecall] = true;
        opened[relevanceScore] = hit.score;
        out.push(opened);
      }
      let pinnedCount = 0;
      let pinnedBytes = 0;
      const overflowPinned: (typeof items)[number][] = [];
      for (const item of standingCandidates) {
        if (emittedIds.has(item.id) || !reverify(item.id)) continue;
        const v = this.registry.version(item.id)!;
        const size = Buffer.byteLength(v.content) + Buffer.byteLength(v.topic);
        if (pinnedCount < PINNED_STANDING_MAX && (pinnedCount === 0 || pinnedBytes + size <= PINNED_STANDING_BYTES)) {
          pinnedCount++;
          pinnedBytes += size;
          if (out.length < limit) {
            emittedIds.add(item.id);
            const opened = compactPractice(item.open(), v);
            opened[standingPinned] = true;
            out.push(opened);
          }
        } else {
          overflowPinned.push(item);
        }
      }
      for (const item of overflowPinned) {
        if (emittedIds.has(item.id) || out.length >= limit || !reverify(item.id)) continue;
        emittedIds.add(item.id);
        const opened = compactPractice(item.open(), this.registry.version(item.id));
        opened[pinnedOverflow] = true;
        out.push(opened);
      }
      return out.slice(0, limit);
    };

    const channels = localChannels(this.registry.host);
    const semanticReady = Boolean(channels && !channels.unavailable);
    if ((mode === "memory" || mode === "individual") && selected.length < limit && scope.query) {
      const seen = new Set(selected.map((s) => s.item.id));
      const candidates = [];
      for (const item of this.eligible(mode, { ...scope, query: "" })) {
        if (seen.has(item.id)) continue;
        const v = this.registry.version(item.id)!;
        if (mode === "memory" && !["fact", "lesson", "pitfall", "decision", "note"].includes(item.kind)) continue;
        if (mode === "individual" && item.kind !== "skill") continue;
        const topicKeys = constraints(v.topic.toLowerCase());
        if (topicKeys.length && !topicKeys.every((k) => identifierIndex(qLower, k) >= 0)) continue;
        const text = mode === "individual" ? searchableAssetText(v) : v.content;
        if (!semanticReady &&
          !relevant(scope.query, v.topic, text, mode === "individual" ? { general: true } : undefined))
          continue;
        candidates.push({
          key: "auto:" + v.id,
          title: v.topic,
          text,
          value: item,
          weight: v.admission === "auto" ? 1.0 : 1.2,
        });
      }
      if (candidates.length) {
        const rankOrP = rankVisibleMaybeAsync(
          candidates,
          scope.query,
          channels,
          { general: true, index: this.registry.host.retrievalIndex() },
        );
        const wasAsync = isPromiseLike(rankOrP);
        return thenMap(rankOrP, ({ hits, semantic }) => {
          const rerankApplied = semantic?.status === "applied" && semantic.rerank;
          const vectorOnly = semantic?.status === "applied" && semantic.vectors && !semantic.rerank;
          const qualified = hits
            .filter((h) => h.priority > 0 ||
              (rerankApplied && h.rerankScore !== undefined
                ? h.rerankScore >= AUTO_RERANK_MIN
                : vectorOnly && h.vectorScore !== undefined
                  ? h.vectorScore >= AUTO_VECTOR_MIN
                  : (h.lexicalScore ?? 0) > 0))
            .map((h) => ({
              item: h.value,
              exact: h.priority > 0,
              score: rerankApplied && h.rerankScore !== undefined ? h.rerankScore + (h.vectorScore ?? 0) * 0.1
                : vectorOnly && h.vectorScore !== undefined ? h.vectorScore + Math.min(0.25, (h.lexicalScore ?? 0) / 8)
                : (h.lexicalScore ?? 0) > 0 ? h.lexicalScore! : h.score,
            }))
            .sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score)
            .slice(0, limit - selected.length);
          return finalize(qualified, wasAsync);
        });
      }
    }
    return finalize([], false);
  }

  suppliedChecks(scope: SupplyScope, epoch: number, limit: number) {
    if (!scope.attemptId || !this.registry.runtime.enabled("individual")) return [];
    const offered = new Set(this.registry.host.store.provenance.mounted(scope.actor, epoch, scope.attemptId));
    if (!offered.size) return [];
    const checks = [];
    for (const item of this.eligible("individual", scope)) {
      if (offered.has(item.id) && practiceOf(this.registry.version(item.id)!)?.verifier)
        checks.push({ version: item.id, kind: item.kind });
      if (checks.length === limit) break;
    }
    return checks;
  }

  individualCheck(scope: SupplyScope, version: string) {
    return this.eligible("individual", scope, { version }).next().value?.open();
  }

  planningMethods(roomId: string, actor: string, versions: string[]) {
    if (!versions.length) return [];
    requireThat(this.registry.host.grant(roomId, actor)?.delegate, "planning_scope_required", 403);
    const scope = { roomId, actor, query: "", planning: planningContext(this.registry.host, actor, roomId) };
    let total = 0;
    return versions.map((version) => {
      const entry = this.eligible("memory", scope, { version }).next().value?.open();
      const requires = this.registry.version(version)?.requires;
      requireThat(entry?.kind === "method" && requires, "method_prerequisite_missing", 403);
      total += Buffer.byteLength(JSON.stringify(entry));
      requireThat(total <= METHOD_PLANNING_BUDGET, "method_budget_exceeded", 422);
      return { version, hash: entry.hash, requires, content: entry.content };
    });
  }

  private commitAssetPageRead(
    actor: string, target: AssetVersion, ref: string, fullText: string, offset: number,
    scope: SupplyScope, via: "keelbay_read" | "individual_assets", mount?: { grants: string[]; authority: string },
  ) {
    const { page, receipt } = originalPage(fullText, offset, 8000, true);
    const epoch = this.registry.host.bus.sessions.get(actor)?.bindingEpoch ?? 1;
    const supplyParents = [...new Set([mount?.authority ?? target.id, ...target.parents])];
    const supplyEntry: Supply = {
      ...this.supply(target, scope, undefined, mount),
      [requiredOriginal]: { ref, handle: ref, hash: receipt.hash, total: receipt.total },
    };
    this.registry.host.store.tx.run((tx) => {
      this.registry.host.recordReads(
        actor,
        [{ via, workId: scope.workId, attemptId: scope.attemptId, parents: supplyParents, ref, ...receipt }],
        tx,
      );
      this.registry.host.recordSupply(scope, [supplyEntry], via, { tx });
    });
    const coverage = scope.attemptId
      ? this.registry.host.store.reads.coverage(scope.attemptId, actor, epoch, ref, receipt.hash, receipt.total)
      : this.registry.host.store.reads.sessionCoverage(actor, epoch, ref, receipt.hash, receipt.total);
    return { target, mount, ref, page, receipt, coverage, fullText, supplyEntry };
  }

  readSkillPage(
    actor: string,
    versionId: string,
    offset: number,
    scope: SupplyScope,
    via: "keelbay_read" | "individual_assets",
  ) {
    requireThat(this.registry.runtime.enabled("individual"), "unavailable", 404);
    const target = this.registry.version(versionId);
    requireThat(
      target && target.mode === "individual" && isPractice(target.kind) && !target.redacted,
      "unavailable",
      404,
    );
    const mounts = this.registry.agentHistory.candidates(scope.actor, scope.agentPin, "individual");
    const mount = mounts?.get(target.assetId);
    const liveOk = mounts &&
      (mount
        ? mount.value.id === target.id && mount.valid()
        : this.registry.canRead(target, scope.actor, scope) && this.registry.usable(target)) &&
      inScope(target, { ...scope, allowPortableSession: Boolean(mount) }) &&
      this.registry.host.canSupplyResource(scope, mount?.authority ?? target.id);
    requireThat(liveOk, "unavailable", 404);
    return this.commitAssetPageRead(
      actor,
      target,
      "skill:" + target.id,
      canonicalPracticeText(target),
      offset,
      scope,
      via,
      mount,
    );
  }

  readMemoryPage(
    actor: string,
    versionId: string,
    offset: number,
    scope: SupplyScope,
    via: "keelbay_read" = "keelbay_read",
  ) {
    requireThat(this.registry.runtime.enabled("memory"), "unavailable", 404);
    const target = this.registry.version(versionId);
    requireThat(
      target && target.mode === "memory" && !target.redacted &&
        this.verifyLiveSupply("memory", scope, { version: target.id }),
      "unavailable",
      404,
    );
    return this.commitAssetPageRead(actor, target, "memory:" + target.id, target.content, offset, scope, via);
  }

  verifyLiveSupply(
    mode: "memory" | "individual" | "team",
    scope: SupplyScope,
    entry: Pick<Supply, "version">,
    checkWork = true,
  ): boolean {
    const v = this.registry.version(entry.version);
    if (!v) return false;
    if (checkWork && scope.workId && scope.attemptId) {
      const work = this.registry.host.service<WorkService>("work");
      if (!work) return false;
      try { work.resourceScope(scope.actor, scope.workId, scope.attemptId); } catch { return false; }
    }
    const mounts = this.registry.agentHistory.candidates(scope.actor, scope.agentPin, mode);
    if (!mounts) return false;
    const mount = mounts.get(v.assetId);
    if (mount && mount.value.id !== v.id) return false;
    if (!mount && !this.registry.canRead(v, scope.actor, scope)) return false;
    if (!this.matchesSupplyScope(v, scope, Boolean(mount)) || !this.userCardAllowed(v, scope)) return false;
    if (v.kind === "method" && (!scope.planning || !v.requires)) return false;
    return (mount ? mount.valid() : this.registry.usable(v)) &&
      this.registry.host.canSupplyResource(scope, mount?.authority ?? v.id);
  }

  lookupPrepared(
    mode: "memory" | "individual", actor: string, input: z.output<typeof memoryQuery> & { offset?: number },
    origin?: TurnOrigin, opts: { deferCommit?: boolean; recheck?: () => void } = {},
  ) {
    opts.recheck?.();
    const via: "individual_assets" | "memory_search" = mode === "individual" ? "individual_assets" : "memory_search";
    const scope = this.lookupScope(actor, input, input.query, origin);
    if (input.planning) {
      requireThat(
        mode === "memory" && scope.roomId && !scope.attemptId &&
          this.registry.host.grant(scope.roomId, actor)?.delegate,
        "planning_scope_required",
        403,
      );
      scope.planning = planningContext(this.registry.host, actor, scope.roomId, origin);
    }
    const { cursor, limit = 12, version, substring = false, offset } = input;
    const availableChannels = localChannels(this.registry.host);
    const ranked = input.ranked ?? (Boolean(scope.query) && !substring && !version && !input.browse &&
      isNaturalLanguageQuery(scope.query, Boolean(availableChannels && !availableChannels.unavailable)));
    requireThat(!input.ranked || (Boolean(scope.query) && !substring), "ranked_query_required", 422);
    if (mode === "memory" && !scope.query && !version && !scope.attemptId && !input.browse) {
      requireThat(!cursor, "stale_cursor");
      return {
        response: { entries: [] as Supply[], nextCursor: null as string | null, needsQuery: true as const },
        meta: {
          mode,
          scope,
          entries: [] as Supply[],
          stamp: () => "",
          hasMore: false,
          via,
          alreadyCommitted: true,
          wasAsync: false,
        } satisfies PreparedLookupMeta,
      };
    }

    const stamp = () => fingerprint([
      mode, actor, this.registry.host.bus.sessions.get(actor)?.bindingEpoch, scope.roomId, scope.projectId, scope.workId,
      scope.attemptId, scope.agentPin, scope.query, ranked, ranked && localChannels(this.registry.host)?.revision,
      scope.planning && [[...scope.planning.roles], [...scope.planning.tools]],
      ...(mode === "memory" ? [substring ? "substring" : "identifier", !!input.browse] : []),
      version, this.registry.host.store.provenance.epoch,
    ]);
    const [token, after] = cursor?.split(".") ?? [];
    if (cursor) requireThat(token === stamp() && Boolean(after) && cursor === token + "." + after, "stale_cursor");
    const epochBefore = this.registry.host.store.provenance.epoch;

    if (mode === "individual" && version && !cursor && !input.query) {
      const target = this.registry.version(version);
      if (target && target.mode === "individual" && isPractice(target.kind) && !target.redacted &&
        (offset !== undefined || Buffer.byteLength(canonicalPracticeText(target), "utf8") > skillInlineMax)) {
        opts.recheck?.();
        const paged = this.readSkillPage(actor, version, offset ?? 0, scope, "individual_assets");
        return {
          response: {
            entries: [{
              ...paged.supplyEntry, content: paged.page.text, readWith: "keelbay_read" as const, refs: [paged.ref],
              skillPage: {
                ref: paged.ref,
                offset: offset ?? 0,
                nextOffset: paged.page.nextOffset,
                byteStart: paged.receipt.start,
                byteEnd: paged.receipt.end,
                total: paged.receipt.total,
                hash: paged.receipt.hash,
                coverage: paged.coverage,
              },
            }],
            nextCursor: null as string | null, nextOffset: paged.page.nextOffset, guidanceNotice: GUIDANCE_YIELD_RULE,
          },
          meta: {
            mode,
            scope,
            entries: [paged.supplyEntry],
            stamp,
            hasMore: false,
            via,
            alreadyCommitted: true,
            wasAsync: false,
          } satisfies PreparedLookupMeta,
        };
      }
    }

    const candidates = this.eligible(mode, ranked ? { ...scope, query: "" } : scope, { version, substring });
    const finalizeLookup = (
      results: Iterable<ReturnType<typeof candidates.next>["value"]>,
      ranking: { engine: string; incomplete: boolean } | undefined,
      wasAsync: boolean,
    ) => {
      opts.recheck?.();
      if (wasAsync && cursor && this.registry.host.store.provenance.epoch !== epochBefore)
        requireThat(false, "stale_cursor");
      const effectiveEntryBudget = Math.min(lookupResponseBudget, 13 * 1024);
      let resume = !cursor;
      let nextCursor: string | null = null;
      let byIdentifier = false;
      let methodBytes = 0;
      let totalBytes = 0;
      let hasMore = false;
      const entries: Supply[] = [];
      for (const v of results) {
        if (!v || (wasAsync && !this.verifyLiveSupply(mode, scope, { version: v.id }))) continue;
        if (!resume) {
          resume = v.id === after;
          continue;
        }
        if (entries.length === limit) {
          hasMore = true;
          nextCursor = entries.length ? stamp() + "." + entries.at(-1)!.version : null;
          break;
        }
        const liveVer = wasAsync ? this.registry.version(v.id) : undefined;
        const liveMounts = wasAsync
          ? this.registry.agentHistory.candidates(scope.actor, scope.agentPin, mode)
          : undefined;
        const rawItem = wasAsync && liveVer
          ? this.supply(liveVer, scope, undefined, liveMounts?.get(liveVer.assetId))
          : v.open();
        let item = mode === "individual" && isPractice(rawItem.kind) &&
          Buffer.byteLength(JSON.stringify(rawItem.content), "utf8") > SKILL_NATIVE_PAGE_BYTES
          ? compactPractice(rawItem, liveVer ?? this.registry.version(v.id))
          : rawItem;
        let itemCost = Buffer.byteLength(JSON.stringify(item), "utf8") + (entries.length ? 1 : 0);
        if (totalBytes + itemCost > effectiveEntryBudget) {
          if (entries.length) {
            hasMore = true;
            nextCursor = stamp() + "." + entries.at(-1)!.version;
            break;
          }
          item = trimSupplyToBudget(item, mode, effectiveEntryBudget);
          itemCost = Buffer.byteLength(JSON.stringify(item), "utf8");
        }
        if (item.kind === "method") {
          const cost = Buffer.byteLength(JSON.stringify(item));
          if (methodBytes + cost > METHOD_PLANNING_BUDGET && entries.length) {
            hasMore = true;
            nextCursor = stamp() + "." + entries.at(-1)!.version;
            break;
          }
          requireThat(cost <= METHOD_PLANNING_BUDGET, "method_budget_exceeded", 422);
          methodBytes += cost;
        }
        totalBytes += itemCost;
        byIdentifier = v.byIdentifier;
        entries.push(item);
      }
      requireThat(resume, "stale_cursor");
      if (!opts.deferCommit) {
        opts.recheck?.();
        this.registry.host.recordSupply(scope, entries, via);
      }
      return {
        response: {
          entries, nextCursor,
          ...(entries.length && mode === "individual" ? { guidanceNotice: GUIDANCE_YIELD_RULE } : {}),
          ...(ranking && { ranking }), ...(byIdentifier && { matchedBy: "topic_identifier" as const }),
        },
        meta: {
          mode,
          scope,
          entries,
          stamp,
          hasMore,
          via,
          alreadyCommitted: false,
          wasAsync,
        } satisfies PreparedLookupMeta,
      };
    };

    if (ranked) {
      const rows = Array.from(candidates, (value) => {
        const v = this.registry.version(value.id)!;
        const original = value.original();
        const weight = v.mode === "memory" && v.admission !== "auto" ? 1.25 : 1.0;
        return original === undefined
          ? { key: "lookup:" + v.id, title: v.topic, text: searchableAssetText(v), value, weight }
          : { key: "orig:" + v.id, title: v.topic, text: original, value, weight };
      });
      const rankOrP = rankVisibleMaybeAsync(
        rows,
        scope.query,
        availableChannels,
        { index: this.registry.host.retrievalIndex() },
      );
      const wasAsync = isPromiseLike(rankOrP);
      return thenMap(rankOrP, ({ hits, ...details }) => {
        const mapped = hits.map(({ value, offset: hitOffset, startByte, reason }) => {
          const original = value.original();
          if (original === undefined || reason === "title") return value;
          const span = reason === "literal" ? matchRange(original, scope.query.toLowerCase(), true) : undefined;
          const sourceHit = {
            hash: originalDigest(original).hash,
            start: startByte,
            offset: hitOffset,
            end: span ? Buffer.byteLength(original.slice(0, span.end)) : startByte,
          };
          return { ...value, open: () => ({ ...value.open(), sourceHit }) };
        });
        return finalizeLookup(mapped, details, wasAsync);
      });
    }
    return finalizeLookup(candidates, undefined, false);
  }

  verifyLiveOwnerMemory(
    versionId: string,
    filter: { roomId?: string; projectId?: string; version?: string },
  ): boolean {
    if (filter.version && versionId !== filter.version) return false;
    for (const v of this.registry.versionsMatching({
      roomId: filter.roomId,
      projectId: filter.projectId,
    })) if (v.id === versionId)
      return true;
    return false;
  }

  lookupOwnerMemoryPrepared(
    input: {
      query: string;
      roomId?: string;
      projectId?: string;
      workId?: string;
      attemptId?: string;
      planning?: boolean;
      version?: string;
      cursor?: string;
      limit?: number;
      ranked?: boolean;
      substring?: boolean;
      browse?: boolean
    },
    opts: { recheck?: () => void } = {},
  ) {
    opts.recheck?.();
    requireThat(!input.workId && !input.attemptId, "work_scope_not_applicable", 422);
    requireThat(!input.planning, "planning_scope_required", 403);
    if (input.projectId)
      requireThat(this.registry.context.activeProject(input.projectId), "project_unavailable", 404);
    if (input.roomId)
      requireThat(this.registry.host.bus.conversations.get(input.roomId)?.kind === "room", "unavailable", 404);
    const { cursor, limit = 12, version, substring = false, browse = false, roomId, projectId } = input;
    const term = input.query.trim();
    const availableChannels = localChannels(this.registry.host);
    const ranked = input.ranked ?? (Boolean(term) && !substring && !version && !browse &&
      isNaturalLanguageQuery(term, Boolean(availableChannels && !availableChannels.unavailable)));
    requireThat(!input.ranked || (Boolean(term) && !substring), "ranked_query_required", 422);

    const filter = { roomId, projectId, version };
    const stamp = () => fingerprint([
      "owner_memory",
      roomId,
      projectId,
      term,
      ranked,
      ranked && localChannels(this.registry.host)?.revision,
      substring ? "substring" : "identifier",
      !!browse,
      version,
      this.registry.host.store.provenance.epoch,
    ]);
    const [token, after] = cursor?.split(".") ?? [];
    if (cursor) requireThat(token === stamp() && Boolean(after) && cursor === token + "." + after, "stale_cursor");
    const epochBefore = this.registry.host.store.provenance.epoch;
    const visible = [...this.registry.versionsMatching({
      roomId,
      projectId,
    })].filter((v) => !version ||
      v.id === version).sort((
      a,
      b,
    ) => a.id.localeCompare(b.id));

    const finalizeOwner = (
      ordered: Array<{ v: AssetVersion; reason?: string }>,
      ranking: { engine: string; incomplete: boolean; semantic?: unknown } | undefined,
      wasAsync: boolean,
    ) => {
      opts.recheck?.();
      if (wasAsync && cursor && this.registry.host.store.provenance.epoch !== epochBefore)
        requireThat(false, "stale_cursor");
      let resume = !cursor;
      let nextCursor: string | null = null;
      let hasMore = false;
      let totalBytes = 0;
      const entries: OwnerMemoryEntry[] = [];
      for (const { v, reason } of ordered) {
        if (wasAsync && !this.verifyLiveOwnerMemory(v.id, filter)) continue;
        if (!resume) {
          resume = v.id === after;
          continue;
        }
        if (entries.length >= limit) {
          hasMore = true;
          nextCursor = entries.length ? stamp() + "." + entries.at(-1)!.version : null;
          break;
        }
        const entry: OwnerMemoryEntry = {
          version: v.id,
          kind: v.kind,
          topic: v.topic,
          scope: v.scope,
          content: v.content,
          ...(reason ? { reason } : {}),
        };
        const cost = Buffer.byteLength(JSON.stringify(entry), "utf8") + (entries.length ? 1 : 0);
        if (entries.length > 0 &&
          totalBytes + cost > lookupResponseBudget) {
          hasMore = true;
          nextCursor = stamp() + "." + entries.at(-1)!.version;
          break;
        }
        totalBytes += cost;
        entries.push(entry);
      }
      requireThat(resume, "stale_cursor");
      return {
        response: { entries, nextCursor, ...(ranking ? { ranking } : {}) },
        meta: { entries, stamp, hasMore, wasAsync, filter } satisfies PreparedOwnerMemoryMeta,
      };
    };

    if (ranked) {
      const rankOrP = rankVisibleMaybeAsync(
        visible.map((v) => ({
          key: "owner:" + v.id,
          title: v.topic,
          text: v.content,
          value: v,
          weight: v.admission !== "auto" ? 1.25 : 1.0,
        })),
        term,
        availableChannels,
        { index: this.registry.host.retrievalIndex() },
      );
      const wasAsync = isPromiseLike(rankOrP);
      return thenMap(
        rankOrP,
        ({ hits, ...details }) => finalizeOwner(hits.map((h) => ({
          v: h.value,
          reason: h.reason,
        })), details, wasAsync),
      );
    }
    const qLower = term.toLowerCase();
    const literalOrdered = !qLower ? visible.map((v) => ({ v })) : visible.flatMap((v) => {
      const inTopic = substring
        ? v.topic.toLowerCase().includes(qLower)
        : matchesMemoryTopic(v.topic, qLower) || v.topic.toLowerCase().includes(qLower);
      return inTopic || v.content.toLowerCase().includes(qLower) ? [{
        v,
        reason: inTopic ? "title" : "literal",
      }] : [];
    });
    return finalizeOwner(literalOrdered, undefined, false);
  }

  lookup(
    mode: "memory" | "individual",
    actor: string,
    input: z.output<typeof memoryQuery> & { offset?: number },
    origin?: TurnOrigin,
    opts?: { recheck?: () => void },
  ) {
    return thenMap(this.lookupPrepared(
      mode,
      actor,
      input,
      origin,
      { deferCommit: true, recheck: opts?.recheck },
    ), ({ response, meta }) => {
      opts?.recheck?.();
      if (!meta.alreadyCommitted) this.registry.host.recordSupply(meta.scope, meta.entries, meta.via);
      return response;
    });
  }
}

function planningContext(host: Host, actor: string, room: string, origin?: TurnOrigin) {
  const work = host.service<WorkService>("work");
  const tools = new Set(host.toolNames(actor, origin?.allowed));
  const roles = new Set<MethodRequires["roles"][number]>();
  if (host.grant(room, actor)?.delegate) roles.add("coordinator");
  const candidates = [...host.bus.sessions.values()].filter((s) =>
    s.id !== actor && s.nativeIdentity && s.communicationEnabled && !s.archivedAt &&
    host.member(room, s.id)?.permissions.includes("write") && work &&
      !work.assignmentHints(room, actor, s.id)?.workRestricted,
  );
  if (candidates.length) roles.add("worker");
  if (candidates.some((a) => candidates.some((b) => {
    if (a.id === b.id || (a.provider === b.provider && a.nativeIdentity === b.nativeIdentity)) return false;
    const left = host.agentPin(a.id);
    const right = host.agentPin(b.id);
    if (!left || !right) return true;
    const first = host.agentAttribution(left);
    const second = host.agentAttribution(right);
    return first && second && first.agentId !== second.agentId;
  }))) roles.add("reviewer");
  return { roles, tools };
}
