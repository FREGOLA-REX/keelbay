import {
  SUPPLY_LIMIT,
  exactRecall,
  pinnedOverflow,
  relevanceScore,
  requireThat,
  standingPinned,
  type Supply,
  type SupplyScope,
} from "./host-contract.js";
import { isPromiseLike } from "./retrieval.js";

const DIRECTORY_TOPIC_MAX = 80;
/** Tightened standing pinned caps so standing pitfalls/decisions never starve MLX recall or skills. */
export const PINNED_STANDING_MAX = 3;
export const PINNED_STANDING_BYTES = 1536;
/** Reserve 60% of the dynamic recall budget for per-turn high-relevance hits & triggered skills. */
const RECALL_RESERVE_RATIO = 0.6;
/** Relative Cliff Cutoff: drop weak recalled tails scoring below 45% of the top recalled hit. */
const RELATIVE_CLIFF_RATIO = 0.45;
/** Dedicated budget for planning-phase abstract methods so they never compete with ordinary memory recall. */
export const METHOD_PLANNING_BUDGET = 9 * 1024;
/** Dedicated dynamic recall budget decoupled from mandatory `required` inputs so full required supplies never starve recall. */
const RECALLED_BUDGET = 4096;
/** Bounded version-keyed in-process projection cache (`§6.4 #2`: max 512 entries / 4 MiB, LRU). */
const PROJECTION_CACHE_MAX_ENTRIES = 512;
const PROJECTION_CACHE_MAX_BYTES = 4 * 1024 * 1024;
export const CONTEXT_RENDER_CONTRACT_VERSION = "context_compiler/v2";

function safeDirectoryTopic(topic: string): string {
  const clean = topic.replace(/[\r\n\t\x00-\x1f]+/g, " ").replace(/\s+/g, " ").trim();
  const chars = [...clean];
  return chars.length <= DIRECTORY_TOPIC_MAX ? clean : chars.slice(0, DIRECTORY_TOPIC_MAX - 1).join("") + "…";
}

export type CompiledSupply = {
  resources: Supply[];
  more: Pick<Supply, "module" | "version" | "kind" | "topic">[];
};

export type SupplementHandler = (scope: SupplyScope, limit: number) => Supply[] | Promise<Supply[]>;

/**
 * Bucketed adaptive ContextCompiler:
 * 1. Mandatory `required` inputs (checked first; cannot be elided).
 * 2. Permanent resident persona/playbook (`usercard`, `playbook`) from `standing` (up to 16 KiB).
 * 3. Per-turn high-relevance MLX/BM25 recalled memories (with Relative Cliff Cutoff at 0.45x top hit,
 *    reserving >= 60% of `remaining` & guaranteed slots) and triggered progressive-disclosure `skill`s.
 * 4. Standing pinned `pitfall`/`decision` bounded strictly to `<= 3 items / 1536 B` from `standing`
 *    (never stealing `remaining`).
 * 5. `overflowPinned` entries go strictly to the `more` directory — NEVER re-sorted ahead of `skill`
 *    or recalled memories and NEVER consuming `remaining`.
 * 6. Planning `method`s draw from a dedicated planning budget without starving ordinary recall.
 */
type CachedProjection = {
  value: CompiledSupply;
  bytes: number;
  /** Earliest wall-clock expiry timestamp (ms) among all involved versions, grants, mounts, and trust policies (`Infinity` if none). */
  minExpiresAtMs: number;
};

/**
 * Per-Host bounded LRU projection cache (`P1-PG-C1-01` / `AQR-PC1-01` / `AQR-PC1-02`).
 * Strictly isolated to a single `Host` instance (zero process-global static state) and
 * enforces wall-clock `minExpiresAtMs` invalidation even when `policy_epoch` has not changed.
 */
export class SupplyProjectionCache {
  private readonly entries = new Map<string, CachedProjection>();
  private totalBytes = 0;
  private hits = 0;
  private misses = 0;

  clear() {
    this.entries.clear();
    this.totalBytes = 0;
  }

  stats() {
    return {
      entries: this.entries.size,
      bytes: this.totalBytes,
      hits: this.hits,
      misses: this.misses,
    };
  }

  read(key: string, now = Date.now()): CompiledSupply | undefined {
    const hit = this.entries.get(key);
    if (!hit) {
      this.misses += 1;
      return undefined;
    }
    if (hit.minExpiresAtMs <= now) {
      this.entries.delete(key);
      this.totalBytes -= hit.bytes;
      this.misses += 1;
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, hit);
    this.hits += 1;
    return { resources: [...hit.value.resources], more: [...hit.value.more] };
  }

  write(key: string, value: CompiledSupply, minExpiresAtMs: number, now = Date.now()) {
    if (!Number.isFinite(minExpiresAtMs) && minExpiresAtMs !== Infinity) return;
    if (minExpiresAtMs <= now) return;
    const bytes = Buffer.byteLength(JSON.stringify(value), "utf8");
    if (bytes > PROJECTION_CACHE_MAX_BYTES) return;
    const existing = this.entries.get(key);
    if (existing) {
      this.entries.delete(key);
      this.totalBytes -= existing.bytes;
    }
    this.entries.set(key, {
      value: { resources: [...value.resources], more: [...value.more] },
      bytes,
      minExpiresAtMs,
    });
    this.totalBytes += bytes;
    while (
      this.entries.size > PROJECTION_CACHE_MAX_ENTRIES ||
      this.totalBytes > PROJECTION_CACHE_MAX_BYTES
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey)!;
      this.entries.delete(oldestKey);
      this.totalBytes -= oldest.bytes;
    }
  }
}

export type CompileCacheControl = {
  cache: SupplyProjectionCache;
  key: string;
  /** Called right before caching (after any async await) to verify epoch stability and return `minExpiresAtMs` (or `null` to skip caching). */
  resolveExpiry: (compiled: CompiledSupply) => number | null;
};

export class ContextCompiler {
  private static costOf(item: Supply, position: number): number {
    return Buffer.byteLength(JSON.stringify(item)) + Number(position > 0);
  }

  /** Synchronous validation of mandatory required resources (safe inside SQLite write transactions). */
  static validateRequired(required: Supply[]) {
    const limit = SUPPLY_LIMIT;
    let remaining = 4096 - 2;
    const provided = required.map((item, index) => {
      const compact =
        item.module === "individual" && this.costOf(item, index) > remaining
          ? { ...item, readWith: undefined, refs: [], sourceCount: item.refs.length }
          : item;
      remaining -= this.costOf(compact, index);
      return compact;
    });
    requireThat(remaining >= 0 && required.length <= limit, "required_guidance_too_large");
    return { provided, remaining };
  }

  private static assemble(required: Supply[], available: Supply[]): CompiledSupply {
    const more: Pick<Supply, "module" | "version" | "kind" | "topic">[] = [];
    const limit = SUPPLY_LIMIT;
    const { provided } = this.validateRequired(required);
    let remaining = RECALLED_BUDGET;
    let standing = 16 * 1024;
    let methodBudget = METHOD_PLANNING_BUDGET;

    const seenVersions = new Set(provided.map((p) => p.version));
    const deduped: Supply[] = [];
    for (const item of available) {
      if (seenVersions.has(item.version)) continue;
      seenVersions.add(item.version);
      deduped.push(item);
    }

    const permanent: Supply[] = [];
    const skills: Supply[] = [];
    const recalled: Supply[] = [];
    const pinned: Supply[] = [];
    const overflow: Supply[] = [];
    const methods: Supply[] = [];

    for (const item of deduped) {
      if (item[pinnedOverflow]) {
        overflow.push(item);
      } else if (item.kind === "usercard" || item.kind === "playbook") {
        permanent.push(item);
      } else if (item.kind === "method") {
        methods.push(item);
      } else if (item.kind === "skill") {
        skills.push(item);
      } else if (item[standingPinned]) {
        pinned.push(item);
      } else if ((item.kind === "pitfall" || item.kind === "decision") && !item[exactRecall] && item[relevanceScore] === undefined) {
        pinned.push(item);
      } else {
        recalled.push(item);
      }
    }

    const byScoreThenExact = (a: Supply, b: Supply) =>
      Number(Boolean(b[exactRecall])) - Number(Boolean(a[exactRecall])) ||
      (b[relevanceScore] ?? 0) - (a[relevanceScore] ?? 0);

    // Order usercard before playbook; pitfall before decision; skills & recalled by exact hit then continuous score.
    permanent.sort((a, b) => (a.kind === "usercard" ? 0 : 1) - (b.kind === "usercard" ? 0 : 1));
    pinned.sort((a, b) => (a.kind === "pitfall" ? 0 : 1) - (b.kind === "pitfall" ? 0 : 1));
    skills.sort(byScoreThenExact);
    recalled.sort(byScoreThenExact);

    // Relative Cliff Cutoff on continuous scores of non-exact per-turn recalled items (both memories and skills).
    const cliffDropped: Supply[] = [];
    const applyCliff = (list: Supply[]): Supply[] => {
      const topScore = list
        .filter((item) => !item[exactRecall] && item[relevanceScore] !== undefined)
        .reduce((max, item) => Math.max(max, item[relevanceScore] ?? 0), 0);
      const kept: Supply[] = [];
      for (const item of list) {
        if (item[exactRecall]) {
          kept.push(item);
          continue;
        }
        const sc = item[relevanceScore];
        if (topScore > 0 && sc !== undefined && sc < topScore * RELATIVE_CLIFF_RATIO && kept.length > 0) {
          cliffDropped.push(item);
        } else {
          kept.push(item);
        }
      }
      return kept;
    };
    const filteredSkills = applyCliff(skills);
    const filteredRecalled = applyCliff(recalled);

    const deferred: Supply[] = [];

    // Bucket 1: Permanent resident persona/playbook (usercard, playbook).
    for (const item of permanent) {
      const cost = this.costOf(item, provided.length);
      if (provided.length >= limit || cost > standing) {
        deferred.push(item);
        continue;
      }
      standing -= cost;
      provided.push(item);
    }

    // Bucket 2: Adaptive 60%-reserved per-turn recalled hits + matched progressive-disclosure skills.
    // Reserve slots BEFORE standing pinned pitfalls/decisions so `1 usercard + 1 playbook + 4 pinned`
    // can NEVER starve relevant skills or MLX-recalled memories!
    const remainingSlotsAfterPerm = Math.max(0, limit - provided.length);
    const reservedForTurn = Math.min(
      remainingSlotsAfterPerm,
      Math.max(
        filteredSkills.length > 0 || filteredRecalled.length > 0 ? 2 : 0,
        Math.ceil(remainingSlotsAfterPerm * RECALL_RESERVE_RATIO),
      ),
    );
    let turnUsedSlots = 0;

    // Interleave top matched skills and top recalled memories so neither crowds out the other.
    // Bucket 2 treats 60% as a reserved slot floor, NOT a hard byte ceiling against `remaining`.
    const turnPool: Supply[] = [];
    const maxLen = Math.max(filteredSkills.length, filteredRecalled.length);
    for (let i = 0; i < maxLen; i++) {
      if (i < filteredSkills.length) turnPool.push(filteredSkills[i]!);
      if (i < filteredRecalled.length) turnPool.push(filteredRecalled[i]!);
    }
    const extraTurn: Supply[] = [];
    for (const item of turnPool) {
      const cost = this.costOf(item, provided.length);
      if (provided.length >= limit) {
        deferred.push(item);
        continue;
      }
      if (item.kind === "skill") {
        if (turnUsedSlots < reservedForTurn && cost <= standing) {
          standing -= cost;
          provided.push(item);
          turnUsedSlots++;
        } else {
          extraTurn.push(item);
        }
      } else {
        if (turnUsedSlots < reservedForTurn && cost <= remaining) {
          remaining -= cost;
          provided.push(item);
          turnUsedSlots++;
        } else {
          extraTurn.push(item);
        }
      }
    }

    // Bucket 3: Standing pinned pitfalls/decisions (same content+topic byte math as asset-recall,
    // strictly capped at <= 3 items / 1536 B from `standing`, keeping slot 1 guaranteed).
    let pinnedCount = 0;
    let pinnedBytes = 0;
    for (const item of pinned) {
      const cost = this.costOf(item, provided.length);
      const pinSize = Buffer.byteLength(item.content) + Buffer.byteLength(item.topic);
      if (
        provided.length < limit &&
        pinnedCount < PINNED_STANDING_MAX &&
        (pinnedCount === 0 || pinnedBytes + pinSize <= PINNED_STANDING_BYTES) &&
        cost <= standing
      ) {
        standing -= cost;
        pinnedCount += 1;
        pinnedBytes += pinSize;
        provided.push(item);
      } else {
        deferred.push(item);
      }
    }

    // Bucket 4: Dedicated planning method budget (does not steal from recalled memories).
    for (const item of methods) {
      const cost = this.costOf(item, provided.length);
      if (provided.length < limit && cost <= methodBudget) {
        methodBudget -= cost;
        provided.push(item);
      } else {
        deferred.push(item);
      }
    }

    // Bucket 5: Fill any remaining free slots with extra per-turn skills/recalled items (never overflowPinned!).
    for (const item of extraTurn) {
      const cost = this.costOf(item, provided.length);
      if (provided.length >= limit) {
        deferred.push(item);
        continue;
      }
      if (item.kind === "skill") {
        if (cost <= standing) {
          standing -= cost;
          provided.push(item);
        } else {
          deferred.push(item);
        }
      } else if (cost <= remaining) {
        remaining -= cost;
        provided.push(item);
      } else {
        deferred.push(item);
      }
    }

    // Overflow pinned items go STRICTLY into the metadata-only `more` directory (never steal `remaining`!).
    for (const item of overflow) deferred.push(item);
    for (const item of cliffDropped) deferred.push(item);

    // Metadata-only directory (`more`) never supplies content excerpts and never earns read receipts.
    let dirBudget = Math.max(remaining, 1024) - 2;
    for (const { module, version, kind, topic } of deferred) {
      const ref = { module, version, kind, topic: safeDirectoryTopic(topic) };
      const cost = Buffer.byteLength(JSON.stringify(ref)) + Number(more.length > 0);
      if (cost > dirBudget || more.length >= limit) break;
      dirBudget -= cost;
      more.push(ref);
    }
    return { resources: provided, more };
  }

  static compile(
    scope: SupplyScope,
    required: Supply[],
    supplements: ReadonlyMap<string, SupplementHandler>,
  ): CompiledSupply {
    const result = this.compileMaybeAsync(scope, required, supplements);
    if (isPromiseLike(result)) {
      throw Error("async_supplement_requires_compileMaybeAsync");
    }
    return result;
  }

  static compileMaybeAsync(
    scope: SupplyScope,
    required: Supply[],
    supplements: ReadonlyMap<string, SupplementHandler>,
    cacheControl?: CompileCacheControl,
  ): CompiledSupply | Promise<CompiledSupply> {
    this.validateRequired(required);
    const cached = cacheControl ? cacheControl.cache.read(cacheControl.key) : undefined;
    if (cached) return cached;
    const limit = SUPPLY_LIMIT;
    const rawResults = [...supplements.values()].map((handler) => handler(scope, 2 * limit));
    const maybeStore = (compiled: CompiledSupply) => {
      if (!cacheControl) return;
      const minExpiresAtMs = cacheControl.resolveExpiry(compiled);
      if (minExpiresAtMs !== null) {
        cacheControl.cache.write(cacheControl.key, compiled, minExpiresAtMs);
      }
    };
    if (rawResults.some(isPromiseLike)) {
      return Promise.all(rawResults).then((chunks) => {
        const compiled = this.assemble(required, chunks.flat());
        maybeStore(compiled);
        return compiled;
      });
    }
    const compiled = this.assemble(required, (rawResults as Supply[][]).flat());
    maybeStore(compiled);
    return compiled;
  }
}
