import { createHmac, randomBytes } from "node:crypto";
import { put, type UnitOfWork } from "@keelbay/core";
import { fingerprint } from "../catalog.js";
import type { Context } from "../context.js";
import type { Host } from "../host.js";
import { tokenizeText } from "../retrieval.js";
import type { AssetVersion, Scope } from "./asset-contract.js";

export type RevivalClass = "match" | "ambiguous" | "distinct";
export type Polarity = "positive" | "negative" | "neutral";

export type LedgerEntry = {
  id: string;
  versionId: string;
  action: "withdrawn" | "rejected";
  kind: AssetVersion["kind"];
  scopeKey: string;
  /** Structured scope kind for hierarchical overlap checks (zero plaintext). */
  scopeKind?: Scope["kind"];
  /** Keyed HMAC of `${scope.kind}:${scope.id}` for hierarchical project/room/session overlap (zero plaintext). */
  scopeIdHash?: string;
  /** Keyed HMACs of active project IDs owning this scope at record time (zero plaintext). */
  projectHashes?: string[];
  topicHash: string;
  textHash: string;
  /** Per-workspace random-keyed HMAC-SHA256 hashes of normalized tokens (zero plaintext, immune to offline dictionary reversal). */
  tokenHashes: string[];
  /** Explicit normative polarity so opposite corrections ("always X" vs "never X") are never misclassified as revivals. */
  polarity?: Polarity;
  /** Keyed HMAC hashes of extracted numeric thresholds/codes so distinct parameter values ("30s" vs "120s") are separated. */
  numberHashes?: string[];
  origins: string[];
  at: string;
};

const WORKSPACE_SCOPE_KEY = fingerprint({ kind: "workspace" });

const numberPattern = /\b\d+(?:\.\d+)?\s*(?:%|ms|milliseconds?|s|seconds?|m|minutes?|h|hours?|d|days?|kb|mb|gb|kib|mib|usd|cny|eur|cents?)?\b/gi;

const DEONTIC_NEGATIVE_CUES =
  /(?:\b(?:never|do\s+not|don't|must\s+not|mustn't|should\s+not|shouldn't|cannot|can't|forbid(?:den)?|prohibit(?:ed)?|ban(?:ned)?|stop\s+using|no\s+longer)\b|(?:禁止|不要|不得|切勿|严禁|绝不|不可|不再|勿用|取消))/i;
const DEONTIC_POSITIVE_CUES =
  /(?:\b(?:always|must|require(?:d|s)?|prefer(?:red)?|enforce|default\s+to|make\s+sure|ensure|keep)\b|(?:总是|必须|始终|务必|优先|默认|一律|强制|确保|坚持|保持))/i;
const NEGATIVE_ACTION_CUES = /(?:\b(?:disable(?:d)?|avoid|skip(?:ping)?|omit(?:ting)?)\b|(?:禁用|避免|跳过))/i;
const POSITIVE_ACTION_CUES = /(?:\b(?:enable(?:d)?)\b|(?:启用))/i;

export function normalizeLedgerText(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

function splitLedgerUnits(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const lines = text
    .split(/\r\n|[\n\r\u2028\u2029]/u)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const line of lines) {
    const sentences = line
      .split(/(?<=[.!?。！？;；])\s+|(?<=[。！？；])(?!\s|$)/u)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const s of sentences) {
      const norm = normalizeLedgerText(s);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      out.push(s);
    }
  }
  return out;
}

function directiveCore(text: string): string {
  let out = normalizeLedgerText(text);
  // Strip only editorial/reminder wrappers. This keeps a genuine opposite
  // polarity cue in the directive while preventing "don't" in "don't forget"
  // from changing the directive's polarity.
  for (let i = 0; i < 3; i += 1) {
    const next = out
      .replace(/(?:\b(?:don't|do\s+not)\s+forget\b|别忘了|不要忘记|remember\s+not\s+to\s+skip)/gi, " ")
      .replace(/^(?:(?:team\s+)?note|fyi|note that|remember|please remember|提醒|注意)\s*[:,\-]?\s+/i, "")
      .replace(/^(?:don't forget|do not forget|别忘了|不要忘记|remember not to skip)\s+/i, "")
      .replace(/\s+/g, " ")
      .trim();
    if (next === out) break;
    out = next;
  }
  return out;
}

function detectPolarity(text: string): Polarity {
  const norm = directiveCore(text);
  const deonticNeg = DEONTIC_NEGATIVE_CUES.test(norm);
  const deonticPos = DEONTIC_POSITIVE_CUES.test(norm);
  const actionNeg = NEGATIVE_ACTION_CUES.test(norm);
  const actionPos = POSITIVE_ACTION_CUES.test(norm);

  const deonticSign = deonticNeg ? -1 : deonticPos ? 1 : 0;
  const actionSign = actionNeg && !actionPos ? -1 : actionPos && !actionNeg ? 1 : 0;

  // Compositional sign: "Always disable X" = (+1)*(-1) = negative;
  // "Never disable X" = (-1)*(-1) = positive (double negation = keep enabled);
  // "Always enable X" = (+1)*(+1) = positive; "Never enforce X" = (-1) = negative.
  const effective = deonticSign !== 0 && actionSign !== 0 ? deonticSign * actionSign : deonticSign || actionSign;
  if (effective > 0) return "positive";
  if (effective < 0) return "negative";
  return "neutral";
}

function hmacToken(secret: string, domain: string, tok: string): string {
  return createHmac("sha256", secret).update(domain).update("\0").update(tok).digest("hex").slice(0, 16);
}

function hmacEntryId(secret: string, idSeed: readonly unknown[]): string {
  return createHmac("sha256", secret).update("entry_id\0").update(JSON.stringify(idSeed)).digest("hex").slice(0, 32);
}

function tokenHashesOf(secret: string, text: string): string[] {
  const norm = normalizeLedgerText(text);
  const out = new Set<string>();
  for (const tok of tokenizeText(norm, { hanMode: "bigram_or_single", minLatinLen: 2, splitCode: false })) {
    out.add(hmacToken(secret, "tok", tok));
  }
  return [...out].sort().slice(0, 128);
}

function numberHashesOf(secret: string, text: string): string[] {
  const norm = directiveCore(text);
  const out = new Set<string>();
  for (const [num] of norm.matchAll(numberPattern)) {
    const match = num.trim().toLowerCase().replace(/\s+/g, "");
    const parsed = match.match(/^(\d+(?:\.\d+)?)(.*)$/);
    if (!parsed) continue;
    const value = Number(parsed[1]);
    const unit = parsed[2] ?? "";
    const canonicalUnit = unit === "milliseconds" || unit === "ms" ? "ms"
      : /^(?:s|second|seconds)$/.test(unit) ? "s"
        : /^(?:m|minute|minutes)$/.test(unit) ? "m"
          : /^(?:h|hour|hours)$/.test(unit) ? "h"
            : /^(?:d|day|days)$/.test(unit) ? "d" : unit;
    out.add(hmacToken(secret, "num", `${value}${canonicalUnit}`));
  }
  return [...out].sort().slice(0, 32);
}

function jaccard(a: readonly string[], b: readonly string[]): number {
  if (!a.length || !b.length) return 0;
  const setB = new Set(b);
  let inter = 0;
  for (const x of a) if (setB.has(x)) inter++;
  const union = a.length + setB.size - inter;
  return union ? inter / union : 0;
}

function hashesContainAll(needles: readonly string[], haystack: readonly string[]): boolean {
  const set = new Set(haystack);
  return needles.every((item) => set.has(item));
}

function isContainmentMatch(entry: LedgerEntry, candidateTokenSet: ReadonlySet<string>): boolean {
  const len = entry.tokenHashes.length;
  if (len < 2) return false;
  let hits = 0;
  for (const tok of entry.tokenHashes) if (candidateTokenSet.has(tok)) hits++;
  if (hits === len) {
    // Full containment: normative directives match from 2+ tokens; non-normative facts match from 4+ tokens
    // to prevent 2-word generic collisions while blocking padded non-normative revivals.
    return (entry.polarity !== undefined && entry.polarity !== "neutral") || len >= 4;
  }
  // Near-full containment (1-token drop on a >= 6-token withdrawn sentence/directive, >= 83% coverage).
  return len >= 6 && hits >= len - 1 && hits / len >= 0.83;
}

/**
 * Durable zero-plaintext anti-revival ledger modeled on RAQS `memory_backfill_ledger`.
 *
 * Security invariants:
 * - Uses a per-workspace random 256-bit HMAC secret stored strictly locally (`memory.ledger_secret`,
 *   never exported in snapshots/overviews) so persisted IDs and hashes cannot be reversed offline.
 * - Persists ONLY keyed HMAC digests, polarity, numeric fingerprints, scope-overlap hashes, and origin keys —
 *   NEVER persists plaintext or raw dense embedding vectors to SQLite.
 * - Enforces hierarchical scope overlap matching `AssetRecall.inScope()` (`workspace` overlaps all scopes;
 *   `project` overlaps its member rooms/sessions; disjoint sibling rooms/projects/sessions never cross-block).
 * - Optional process-memory-only vector similarity enhancement (`ephemeralVectors`) is
 *   strictly volatile and never touches disk.
 */
export class MemoryLedger {
  private readonly entries: Map<string, LedgerEntry>;
  private readonly secretStore: Map<string, { hmacKey: string }>;
  /** Strictly process-memory-only optional semantic vectors (NEVER written to SQLite). */
  private readonly ephemeralVectors = new Map<string, readonly number[]>();

  constructor(private readonly host: Host) {
    this.entries = host.store.records("memory.ledger");
    this.secretStore = host.store.records("memory.ledger_secret");
  }

  private ensureSecret(tx?: UnitOfWork): string {
    const existing = this.secretStore.get("workspace");
    if (existing?.hmacKey) return existing.hmacKey;
    const created = { hmacKey: randomBytes(32).toString("hex") };
    const activeTx = tx ?? this.host.store.tx.active;
    if (activeTx) {
      this.host.store.putRecord(activeTx, "memory.ledger_secret", "workspace", created);
      put(activeTx, this.secretStore, "workspace", created);
    }
    else if (!this.host.store.isClosed) {
      this.host.store.tx.run((unit) => {
        this.host.store.putRecord(unit, "memory.ledger_secret", "workspace", created);
        put(unit, this.secretStore, "workspace", created);
      });
    } else {
      this.secretStore.set("workspace", created);
    }
    return created.hmacKey;
  }

  private projectIdsForScope(scope: Scope): string[] {
    if (!scope.id) return [];
    if (scope.kind === "project") return [scope.id];
    const ctx = this.host.service<Context>("context");
    if (!ctx) return [];
    if (scope.kind === "room") return ctx.activeProjectsForSource(scope.id);
    if (scope.kind === "session") {
      return [...new Set([
        ...ctx.activeProjectsForSource(scope.id),
        ...ctx.activeProjectsForSource("dm_" + scope.id),
      ])];
    }
    return [];
  }

  private scopesOverlap(secret: string, entry: LedgerEntry, candidateScope: Scope, candidateScopeKey: string): boolean {
    if (entry.scopeKey === candidateScopeKey) return true;
    // `workspace` recalls into every room, project, and session — overlap both directions.
    if (candidateScope.kind === "workspace") return true;
    if (entry.scopeKind === "workspace" || entry.scopeKey === WORKSPACE_SCOPE_KEY) return true;

    const ctx = this.host.service<Context>("context");
    // `project` withdrawn -> candidate in member `room` or `session`.
    if (
      entry.scopeKind === "project" &&
      entry.scopeIdHash &&
      (candidateScope.kind === "room" || candidateScope.kind === "session") &&
      candidateScope.id
    ) {
      return this.projectIdsForScope(candidateScope).some(
        (pid) => hmacToken(secret, "scope", `project:${pid}`) === entry.scopeIdHash,
      );
    }
    // `room` or `session` withdrawn -> candidate at owning `project`.
    if (
      candidateScope.kind === "project" &&
      candidateScope.id &&
      (entry.scopeKind === "room" || entry.scopeKind === "session")
    ) {
      const candProjHash = hmacToken(secret, "scope", `project:${candidateScope.id}`);
      if (entry.projectHashes?.includes(candProjHash)) return true;
      if (entry.scopeIdHash && ctx) {
        const proj = ctx.activeProject(candidateScope.id);
        if (proj) {
          for (const src of proj.sources) {
            if (hmacToken(secret, "scope", `${entry.scopeKind}:${src}`) === entry.scopeIdHash) return true;
            if (entry.scopeKind === "session" && src.startsWith("dm_")) {
              if (hmacToken(secret, "scope", `session:${src.slice(3)}`) === entry.scopeIdHash) return true;
            }
          }
        }
      }
    }
    return false;
  }

  /** Optional volatile in-memory vector cache hook (never persisted to disk). */
  attachEphemeralVector(entryId: string, vec: readonly number[]) {
    this.ephemeralVectors.set(entryId, vec);
  }

  clearEphemeralVectors() {
    this.ephemeralVectors.clear();
  }

  record(
    tx: UnitOfWork,
    v: AssetVersion,
    action: "withdrawn" | "rejected",
    lookupVersion?: (id: string) => AssetVersion | undefined,
  ) {
    if (v.mode !== "memory" || !v.content) return;
    const secret = this.ensureSecret(tx);
    const now = new Date().toISOString();
    const seen = new Set<string>();
    const visitedVersions = new Set<string>();

    const writeEntry = (
      idSeed: unknown[],
      versionId: string,
      kind: AssetVersion["kind"],
      scope: Scope,
      topic: string,
      rawText: string,
      origins: readonly string[],
    ) => {
      const norm = normalizeLedgerText(rawText);
      if (!norm) return;
      const scopeKey = fingerprint(scope);
      const scopeIdHash = scope.id ? hmacToken(secret, "scope", `${scope.kind}:${scope.id}`) : undefined;
      const projectHashes = [...new Set(
        this.projectIdsForScope(scope).map((pid) => hmacToken(secret, "scope", `project:${pid}`)),
      )].sort();
      const topicNorm = normalizeLedgerText(topic);
      const sortedOrigins = [...new Set(origins)].sort();
      const dedupKey = `${scopeKey}\0${topicNorm}\0${norm}\0${sortedOrigins.join(",")}`;
      if (seen.has(dedupKey)) return;
      seen.add(dedupKey);
      const entry: LedgerEntry = {
        id: hmacEntryId(secret, idSeed),
        versionId,
        action,
        kind,
        scopeKey,
        scopeKind: scope.kind,
        ...(scopeIdHash ? { scopeIdHash } : {}),
        ...(projectHashes.length ? { projectHashes } : {}),
        topicHash: hmacToken(secret, "topic", topicNorm),
        textHash: hmacToken(secret, "text", norm),
        tokenHashes: tokenHashesOf(secret, norm),
        polarity: detectPolarity(norm),
        numberHashes: numberHashesOf(secret, norm),
        origins: sortedOrigins,
        at: now,
      };
      this.host.store.putRecord(tx, "memory.ledger", entry.id, entry);
      put(tx, this.entries, entry.id, entry);
    };

    const recordDecomposed = (target: AssetVersion, rootVersionId: string, isPrimary: boolean) => {
      if (visitedVersions.has(target.id) || target.mode !== "memory" || !target.content || target.redacted) return;
      visitedVersions.add(target.id);

      const wholeId = isPrimary
        ? ["ledger/v2", target.id, action]
        : ["ledger/v2/merged", rootVersionId, target.id, action];
      writeEntry(wholeId, rootVersionId, target.kind, target.scope, target.topic, target.content, target.support);

      if (target.claims?.length) {
        for (let idx = 0; idx < target.claims.length; idx++) {
          const claim = target.claims[idx]!;
          const claimOrigins = claim.support.length ? claim.support : target.support;
          const claimKey = hmacToken(secret, "id_text", normalizeLedgerText(claim.text));
          writeEntry(
            ["ledger/v2/claim", rootVersionId, target.id, action, idx, claimKey],
            rootVersionId,
            target.kind,
            target.scope,
            target.topic,
            claim.text,
            claimOrigins,
          );
        }
      }

      const units = splitLedgerUnits(target.content);
      if (units.length > 1) {
        for (let idx = 0; idx < units.length; idx++) {
          const unit = units[idx]!;
          const unitKey = hmacToken(secret, "id_text", normalizeLedgerText(unit));
          writeEntry(
            ["ledger/v2/unit", rootVersionId, target.id, action, idx, unitKey],
            rootVersionId,
            target.kind,
            target.scope,
            target.topic,
            unit,
            target.support,
          );
        }
      }

      if (target.mergedFrom?.length && lookupVersion) {
        for (const srcId of target.mergedFrom) {
          const src = lookupVersion(srcId);
          if (src) recordDecomposed(src, rootVersionId, false);
        }
      }
    };

    recordDecomposed(v, v.id, true);
  }

  private classifySingle(candidate: {
    origins: readonly string[];
    text: string;
    topic: string;
    scope: Scope;
    ephemeralVector?: readonly number[];
  }): { status: RevivalClass; matchedVersionId?: string } {
    const secret = this.ensureSecret();
    const norm = normalizeLedgerText(candidate.text);
    const textHash = hmacToken(secret, "text", norm);
    const topicHash = hmacToken(secret, "topic", normalizeLedgerText(candidate.topic));
    const scopeKey = fingerprint(candidate.scope);
    const candidateTokens = tokenHashesOf(secret, norm);
    const candidateTokenSet = new Set(candidateTokens);
    const candidatePolarity = detectPolarity(norm);
    const candidateNumbers = numberHashesOf(secret, norm);
    const originSet = new Set(candidate.origins);

    let ambiguousVersion: string | undefined;
    for (const entry of this.entries.values()) {
      const sharesOrigin = entry.origins.some((o) => originSet.has(o));
      const sameScope = this.scopesOverlap(secret, entry, candidate.scope, scopeKey);
      const sameTopic = entry.topicHash === topicHash;
      const exactText = entry.textHash === textHash;

      if (exactText && (sharesOrigin || sameScope)) {
        return { status: "match", matchedVersionId: entry.versionId };
      }

      // Opposite normative polarity (e.g. "always X" vs "never X") or distinct numeric thresholds
      // ("timeout 30s" vs "timeout 120s") must NEVER be hard-killed as a revival match!
      const oppositePolarity =
        candidatePolarity !== "neutral" &&
        entry.polarity !== undefined &&
        entry.polarity !== "neutral" &&
        candidatePolarity !== entry.polarity;
      const distinctNumbers =
        candidateNumbers.length > 0 &&
        (entry.numberHashes?.length ?? 0) > 0 &&
        // Extra wrapper/ticket numbers are allowed. A replacement remains
        // distinct only when a withdrawn number is absent from the candidate.
        !hashesContainAll(entry.numberHashes!, candidateNumbers);

      const sim = jaccard(candidateTokens, entry.tokenHashes);
      let vecSim = 0;
      if (candidate.ephemeralVector) {
        const storedVec = this.ephemeralVectors.get(entry.id);
        if (storedVec && storedVec.length === candidate.ephemeralVector.length) {
          let dot = 0;
          for (let i = 0; i < storedVec.length; i++) dot += storedVec[i]! * candidate.ephemeralVector[i]!;
          vecSim = dot;
        }
      }

      if (!oppositePolarity && !distinctNumbers) {
        if (
          (sharesOrigin && (sim >= 0.8 || vecSim >= 0.92)) ||
          (sameScope && (sim >= 0.85 || vecSim >= 0.94)) ||
          ((sharesOrigin || sameScope) && isContainmentMatch(entry, candidateTokenSet))
        ) {
          return { status: "match", matchedVersionId: entry.versionId };
        }
      }
      if (
        (sharesOrigin && (sim >= 0.35 || sameTopic)) ||
        (sameScope && !oppositePolarity && (sim >= 0.5 || (sameTopic && sim >= 0.35)))
      ) {
        ambiguousVersion ??= entry.versionId;
      }
    }
    if (ambiguousVersion) return { status: "ambiguous", matchedVersionId: ambiguousVersion };
    return { status: "distinct" };
  }

  classify(candidate: {
    origins: readonly string[];
    text: string;
    topic: string;
    scope: Scope;
    ephemeralVector?: readonly number[];
  }): { status: RevivalClass; matchedVersionId?: string } {
    if (!this.entries.size) return { status: "distinct" };
    const whole = this.classifySingle(candidate);
    if (whole.status === "match") return whole;
    const units = splitLedgerUnits(candidate.text);
    if (units.length > 1) {
      let firstAmbiguousVersion: string | undefined = whole.matchedVersionId;
      for (const unit of units) {
        const res = this.classifySingle({ ...candidate, text: unit, ephemeralVector: undefined });
        if (res.status === "match") {
          // Any single decomposed line/sentence matching a withdrawn entry hard-blocks the candidate;
          // appending benign lines or sentences must NEVER downgrade a revival to `ambiguous` or `distinct`.
          return res;
        }
        if (res.status === "ambiguous") firstAmbiguousVersion ??= res.matchedVersionId;
      }
      if (firstAmbiguousVersion) return { status: "ambiguous", matchedVersionId: firstAmbiguousVersion };
    }
    return whole;
  }

  /** Zero-plaintext containment check for prefix/suffix/padded wrappers around a withdrawn directive or fact
   * across overlapping scopes, preserving opposite-polarity corrections and distinct numeric clauses. */
  containsWithdrawnDirective(candidate: {
    origins: readonly string[];
    text: string;
    topic: string;
    scope: Scope;
  }): boolean {
    if (!this.entries.size) return false;
    const secret = this.ensureSecret();
    const scopeKey = fingerprint(candidate.scope);
    const originSet = new Set(candidate.origins);
    const units = splitLedgerUnits(candidate.text);
    const checks = units.length > 1 ? [candidate.text, ...units] : [candidate.text];

    for (const chunk of checks) {
      const norm = normalizeLedgerText(chunk);
      const chunkTokenSet = new Set(tokenHashesOf(secret, norm));
      if (chunkTokenSet.size < 2) continue;
      const chunkPolarity = detectPolarity(norm);
      const chunkNumbers = numberHashesOf(secret, norm);
      for (const entry of this.entries.values()) {
        if (entry.tokenHashes.length < 2) continue;
        const sharesOrigin = entry.origins.some((o) => originSet.has(o));
        const sameScope = this.scopesOverlap(secret, entry, candidate.scope, scopeKey);
        if (!sharesOrigin && !sameScope) continue;
        const oppositePolarity =
          chunkPolarity !== "neutral" &&
          entry.polarity !== undefined &&
          entry.polarity !== "neutral" &&
          chunkPolarity !== entry.polarity;
        const distinctNumbers =
          chunkNumbers.length > 0 &&
          (entry.numberHashes?.length ?? 0) > 0 &&
          // Extra wrapper/ticket numbers are allowed. A replacement remains
          // distinct only when a withdrawn number is absent from the candidate.
          !hashesContainAll(entry.numberHashes!, chunkNumbers);
        if (!oppositePolarity && !distinctNumbers && isContainmentMatch(entry, chunkTokenSet)) {
          return true;
        }
      }
    }
    return false;
  }

  list(): LedgerEntry[] {
    return [...this.entries.values()];
  }
}
