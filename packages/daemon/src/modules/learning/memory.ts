import { requireThat } from "../host.js";
import { excerpt, identifierIndex, identifierTerms, originalDigest } from "../source-text.js";
import type { AssetVersion } from "./asset-contract.js";
import type { Registry } from "./registry.js";

export const memoryLimit = 1500;

export function matchesMemoryTopic(text: string, phrase: string) {
  if (!/[0-9]/.test(phrase)) return text.includes(phrase);
  return identifierIndex(text, phrase) >= 0;
}

/** Literal phrases win. A single code in a longer question can also locate
 * an approved topic. Never choose between multiple numbers or scan sources. */
export function memorySearch(query: string) {
  const numbered = identifierTerms(query);
  if (!numbered) return;
  return {
    matches: (text: string) => matchesMemoryTopic(text, query),
    topicHint: numbered.length === 1 && numbered[0] !== query ? numbered[0] : undefined,
  };
}

/** Preserve the original order, including negation, exceptions and later
 * corrections. A locally extracted note makes no claim about which rule won. */
export function quoteMemory(original: string) {
  const text = original.trim();
  requireThat(text, "empty_source");
  const heading = text
    .split(/\r?\n/, 1)[0]!
    .replace(/^#{1,6}\s+/, "")
    .trim();
  const topic = excerpt(heading || text, 38).trim();
  if (text.length <= memoryLimit) return { topic, content: text };

  const gap = "\n[…]\n";
  const size = Math.floor((memoryLimit - gap.length) / 2);
  const start = excerpt(text, size);
  const end = excerpt(text, text.length, text.length - size);
  // Prefer line breaks when they leave enough context at both ends.
  const left = start.lastIndexOf("\n");
  const right = end.indexOf("\n");
  const first = left >= size / 2 ? start.slice(0, left) : start;
  const last = right >= 0 && right < size / 2 ? end.slice(right + 1) : end;
  return { topic, content: first.trimEnd() + gap + last.trimStart(), partialQuote: true as const };
}

/** Explicit adoption is still required. Coverage only establishes which
 * bytes were made available for the owner's review, never comprehension. */
export function quoteReviewed(registry: Registry, v: AssetVersion) {
  if (!v.partialQuote) return true;
  if (v.support.length !== 1 || !v.grants[0]) return false;
  const source = registry.source(v.grants[0]);
  const { hash, total } = originalDigest(source.record.text);
  return registry.host.store.reads.learningCovered(source.origin, hash, total);
}

// History follows immutable revision, merge, rescope and split lineage.
// A replaced or revoked original stays in `sources` for audit, while `support`
// strictly reflects currently live, verifiable endorsements.
export function memoryEvidence(registry: Registry, v: AssetVersion, supported: boolean) {
  const sources = new Set<string>();
  const seen = new Set<string>();
  const walk = (cursor?: AssetVersion) => {
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      for (const origin of cursor.lineageSources ?? []) sources.add(origin);
      for (const origin of cursor.support) sources.add(origin);
      for (const claim of cursor.claims ?? []) for (const origin of claim.support) sources.add(origin);
      cursor = cursor.baseline ? registry.version(cursor.baseline) : undefined;
    }
  };
  walk(v);
  const activeGrants = supported ? registry.liveGrants(v) : [];
  const support = [...new Set(activeGrants.map(g => registry.source(g).origin))].sort();
  const claimSupport = v.claims?.length
    ? {
        total: v.claims.length,
        live: v.claims.filter(c => c.grants.some(g => !registry.context.learningRevoked(g))).length,
      }
    : undefined;
  return {
    sources: [...sources].sort(),
    support,
    activeGrants,
    ...(claimSupport && { claimSupport }),
  };
}
