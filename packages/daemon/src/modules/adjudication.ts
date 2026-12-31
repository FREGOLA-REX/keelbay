import { createHash } from "node:crypto";

export type AdjudicationOriginal = {
  id: string;
  text: string;
  /** Optional precomputed content digest (e.g. Keelbay `hashOf(evidence)`) when verifying hash-bound outputs. */
  digest?: string;
};

export type DisagreementRow = {
  question: string;
  entries: readonly string[];
  sources: readonly string[];
};

export type RankingEntry = {
  entry: string;
  rank: number;
  supported: string;
  problems: string;
};

export type AdjudicationVerdict = {
  winner: string;
  ranking: readonly RankingEntry[];
  reasons: string;
};

export type ReadReceipt = {
  originalId: string;
  digest: string;
  at: string;
};

export type AdjudicationResult<T = undefined> =
  | { ok: true; record?: T }
  | { ok: false; error: string };

export type AdjudicationSession = {
  recordDisagreements(rows: readonly DisagreementRow[]): AdjudicationResult;
  recordRead(originalId: string, contentDigest: string): AdjudicationResult<ReadReceipt>;
  submitRanking(verdict: AdjudicationVerdict): AdjudicationResult<{
    verdict: AdjudicationVerdict;
    disagreements: readonly DisagreementRow[];
    readReceipts: readonly ReadReceipt[];
    at: string;
  }>;
  state(): {
    candidates: readonly string[];
    requiredOriginals: readonly string[];
    disagreements: readonly DisagreementRow[];
    readReceipts: readonly ReadReceipt[];
    verdict?: AdjudicationVerdict;
  };
};

export function adjudicationDigest(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 24);
}

/**
 * Multi-candidate adjudication gate (ported from RAQS `studio/src/team/adjudication.ts`):
 * forces structured disagreement extraction covering all candidates AND verifiable read receipts
 * for every required/referenced original before any ranking verdict is accepted.
 */
export function createAdjudicationSession(input: {
  candidates: readonly string[];
  originals: readonly AdjudicationOriginal[];
  requiredOriginals?: readonly string[];
}): AdjudicationSession {
  const candidateSet = new Set(input.candidates.filter((c) => typeof c === "string" && c.trim().length > 0));
  // W25-DEFECT-03 + W25-DEFECT-04: Reject duplicate/empty original IDs & empty/whitespace explicit digests,
  // and eagerly snapshot original text + canonical expectedDigest so post-creation caller mutation has zero effect.
  let initError: string | undefined;
  const originalsById = new Map<string, { readonly id: string; readonly text: string; readonly expectedDigest: string }>();
  for (const o of input.originals) {
    if (typeof o?.id !== "string" || !o.id.trim()) {
      initError ??= "invalid_original_id";
      continue;
    }
    if (originalsById.has(o.id)) {
      initError ??= `duplicate_original:${o.id}`;
      continue;
    }
    if (o.digest !== undefined && (typeof o.digest !== "string" || !o.digest.trim())) {
      initError ??= `invalid_original_digest:${o.id}`;
      continue;
    }
    const text = String(o.text ?? "");
    const expectedDigest = o.digest ? o.digest : adjudicationDigest(text);
    originalsById.set(o.id, { id: o.id, text, expectedDigest });
  }
  if (candidateSet.size === 0) {
    initError ??= "candidates_required";
  }
  // W24-DEFECT-01: Never silently drop missing/misnamed requiredOriginals; retain all and fail closed.
  const baseRequired = new Set(input.requiredOriginals ?? []);
  const missingRequired = [...baseRequired].filter((id) => typeof id !== "string" || !id || !originalsById.has(id));
  if (missingRequired.length) {
    initError ??= `unknown_required_original:${missingRequired[0]}`;
  }
  let required = new Set<string>(baseRequired);
  const readReceipts = new Map<string, ReadReceipt>();
  let disagreements: DisagreementRow[] = [];
  let acceptedVerdict: AdjudicationVerdict | undefined;

  const cloneDisagreements = (): DisagreementRow[] =>
    disagreements.map((d) => ({
      question: d.question,
      entries: [...d.entries],
      sources: [...d.sources],
    }));
  const cloneReceipts = (): ReadReceipt[] => [...readReceipts.values()].map((r) => ({ ...r }));
  const cloneVerdict = (v: AdjudicationVerdict): AdjudicationVerdict => ({
    winner: v.winner,
    ranking: v.ranking.map((r) => ({ ...r })),
    reasons: v.reasons,
  });

  return {
    recordDisagreements(rows) {
      // W24-DEFECT-07: Reject mutations once verdict is finalized.
      if (acceptedVerdict) {
        return { ok: false, error: "session_finalized" };
      }
      if (initError) {
        return { ok: false, error: initError };
      }
      if (!rows.length) {
        return { ok: false, error: "disagreement_matrix_empty" };
      }
      // W24-DEFECT-06: Validate all rows and candidate coverage into local sets BEFORE mutating state.
      const covered = new Set<string>();
      const nextSources = new Set<string>();
      for (const row of rows) {
        if (!row.question?.trim()) {
          return { ok: false, error: "disagreement_question_required" };
        }
        if (!row.entries.length) {
          return { ok: false, error: "disagreement_entries_required" };
        }
        // W25-DEFECT-02: Fail closed on empty disagreement sources whenever originals exist.
        if (originalsById.size > 0 && !row.sources.length) {
          return { ok: false, error: "disagreement_sources_required" };
        }
        for (const entry of row.entries) {
          if (!candidateSet.has(entry)) {
            return { ok: false, error: `unknown_candidate:${entry}` };
          }
          covered.add(entry);
        }
        for (const src of row.sources) {
          if (!originalsById.has(src)) {
            return { ok: false, error: `unknown_original:${src}` };
          }
          nextSources.add(src);
        }
      }
      for (const cand of candidateSet) {
        if (!covered.has(cand)) {
          return { ok: false, error: `candidate_uncovered:${cand}` };
        }
      }
      required = new Set<string>([...baseRequired, ...nextSources]);
      disagreements = rows.map((r) => ({
        question: r.question.trim(),
        entries: [...new Set(r.entries)],
        sources: [...new Set(r.sources)],
      }));
      return { ok: true };
    },

    recordRead(originalId, contentDigest) {
      if (acceptedVerdict) {
        return { ok: false, error: "session_finalized" };
      }
      if (initError) {
        return { ok: false, error: initError };
      }
      const orig = originalsById.get(originalId);
      if (!orig) {
        return { ok: false, error: `unknown_original:${originalId}` };
      }
      const expected = orig.expectedDigest;
      if (typeof contentDigest !== "string" || !contentDigest || contentDigest !== expected) {
        return { ok: false, error: "digest_mismatch" };
      }
      const receipt: ReadReceipt = {
        originalId,
        digest: expected,
        at: new Date().toISOString(),
      };
      readReceipts.set(originalId, receipt);
      return { ok: true, record: { ...receipt } };
    },

    submitRanking(verdict) {
      if (acceptedVerdict) {
        return { ok: false, error: "session_finalized" };
      }
      if (initError) {
        return { ok: false, error: initError };
      }
      if (!disagreements.length) {
        return { ok: false, error: "disagreement_matrix_required" };
      }
      // W25-DEFECT-02: Never finalize with zero required/verified originals when originals were supplied.
      if (originalsById.size > 0 && required.size === 0) {
        return { ok: false, error: "required_originals_empty" };
      }
      const unread: string[] = [];
      for (const reqId of required) {
        if (!readReceipts.has(reqId)) unread.push(reqId);
      }
      if (unread.length) {
        return { ok: false, error: `unread_required_originals:${unread.join(",")}` };
      }
      if (!candidateSet.has(verdict.winner)) {
        return { ok: false, error: `unknown_winner:${verdict.winner}` };
      }
      if (!verdict.ranking.length || !verdict.reasons.trim()) {
        return { ok: false, error: "ranking_and_reasons_required" };
      }
      // W24-DEFECT-02: Enforce full candidate coverage, unique contiguous ranks 1..N, and winner === rank#1.
      const seenEntries = new Set<string>();
      const seenRanks = new Set<number>();
      let topEntry: string | undefined;
      for (const item of verdict.ranking) {
        if (!candidateSet.has(item.entry)) {
          return { ok: false, error: `unknown_ranked_candidate:${item.entry}` };
        }
        if (seenEntries.has(item.entry)) {
          return { ok: false, error: `duplicate_ranked_candidate:${item.entry}` };
        }
        seenEntries.add(item.entry);
        if (!Number.isInteger(item.rank) || item.rank < 1 || item.rank > candidateSet.size) {
          return { ok: false, error: `invalid_rank:${item.rank}` };
        }
        if (seenRanks.has(item.rank)) {
          return { ok: false, error: `duplicate_rank:${item.rank}` };
        }
        seenRanks.add(item.rank);
        if (item.rank === 1) topEntry = item.entry;
      }
      for (const cand of candidateSet) {
        if (!seenEntries.has(cand)) {
          return { ok: false, error: `ranking_incomplete:${cand}` };
        }
      }
      if (topEntry !== verdict.winner) {
        return { ok: false, error: `winner_rank_mismatch:${verdict.winner}` };
      }
      acceptedVerdict = {
        winner: verdict.winner,
        ranking: verdict.ranking.map((r) => ({ ...r })),
        reasons: verdict.reasons.trim(),
      };
      return {
        ok: true,
        record: {
          verdict: cloneVerdict(acceptedVerdict),
          disagreements: cloneDisagreements(),
          readReceipts: cloneReceipts(),
          at: new Date().toISOString(),
        },
      };
    },

    state() {
      return {
        candidates: [...candidateSet],
        requiredOriginals: [...required],
        disagreements: cloneDisagreements(),
        readReceipts: cloneReceipts(),
        ...(acceptedVerdict ? { verdict: cloneVerdict(acceptedVerdict) } : {}),
      };
    },
  };
}
