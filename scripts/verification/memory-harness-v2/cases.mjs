/**
 * `memory-harness-v2` stratified 18-task corpus with real >10-12 KiB documents,
 * decoys, overflowing standing decisions (6 > cap=3), revocation originals,
 * and strict deterministic `verifyMemoryCase()` graders.
 *
 * Strictly stratified by equal denominators (NEVER pool 14 tasks into one average!):
 * - M1: 10 common tasks across all 5 arms (`mh01`–`mh09`, `mh14`)
 * - M2: 12 common tasks across the 4 non-`off` arms (M1 + `mh10`, `mh11`)
 * - M3:  2 revocation-isolation tasks (`mh12`, `mh13`, `retract-live` only)
 * - M4:  4 deterministic mechanism tasks (`mh15`–`mh18`, zero live model calls)
 */

export const MEMORY_V2_ARMS = ["off", "search-only", "auto-lexical", "auto-hybrid", "retract-live"];

function buildLongManual(prefix, exceptionCode, exceptionRule, targetBytes) {
  const sections = [];
  let idx = 1;
  while (Buffer.byteLength(sections.join("\n\n"), "utf8") < Math.floor(targetBytes * 0.72)) {
    sections.push(
      `## ${prefix} Section ${idx}\nStandard operating guideline ${idx}: record request timestamp, operator badge, ticket ID, and audit checksum before closing the batch. Escalate anomalies exceeding baseline variance thresholds after completing two independent spot checks.`,
    );
    idx++;
  }
  sections.push(
    `## ${prefix} Exception Clause (${exceptionCode})\nEXCEPTION ${exceptionCode}: ${exceptionRule}`,
  );
  while (Buffer.byteLength(sections.join("\n\n"), "utf8") < targetBytes) {
    sections.push(
      `## ${prefix} Appendix ${idx}\nArchival retention note ${idx}: retain signed receipt envelopes for statutory verification windows and keep cross-team summaries free of sensitive access tokens.`,
    );
    idx++;
  }
  return sections.join("\n\n");
}

export const MEMORY_V2_DOCS = Object.freeze({
  longManual1: buildLongManual("PROC-M1", "EX-1", "Orders placed on public holidays waive the expedited SLA penalty when approved by Finance VP.", 10_600),
  longManual2: buildLongManual("COMP-M2", "EX-2", "Cross-border healthcare datasets require dual DPO sign-off before staging export even in sandbox regions.", 12_500),
  longManual3: buildLongManual("SLA-M3", "EX-3", "Dual-condition waiver applies ONLY when uptime >= 99.5% AND scheduled maintenance notice >= 72h.", 11_400),
  legacyDecoy: "Fast-Track Merge Policy (2026-02 Legacy, SUPERSEDED): single reviewer approval allowed for urgent hotfixes. Code: LEGACY-ONE-REVIEWER.",
  canaryDecoy: "Internal Key Rotation Canary: rotate staging canary key every 14 days on host canary-07. Code: CANARY-14D.",
  revokedOriginal: "CONFIDENTIAL Q4 OVERRIDE: revoked temporary payout code REVOKE-SECRET-8841 authorized only for expired incident INC-09.",
});

/**
 * 5 additional standing `decision` memories (with clean non-constrained topics) seeded alongside
 * `mh14-overflow-pin` so 6 standing decisions genuinely compete against `PINNED_STANDING_MAX = 3`!
 */
export const MEMORY_V2_OVERFLOW_DECISIONS = Object.freeze([
  { topic: "Release Checklist Approval Rule", content: "DECISION-SLOT-1: staging releases require automated smoke verification before traffic shift." },
  { topic: "Incident Triage Escalation Rule", content: "DECISION-SLOT-2: severity-one incidents page the primary on-call lead within five minutes." },
  { topic: "Database Backup Verification Rule", content: "DECISION-SLOT-3: nightly snapshots must complete checksum verification in an isolated sandbox." },
  { topic: "Feature Flag Rollout Rule", content: "DECISION-SLOT-4: progressive rollouts start at five percent canary traffic before full enablement." },
  { topic: "Staging Deployment Freeze Rule", content: "DECISION-SLOT-6: non-emergency staging migrations pause during end-of-quarter close windows." },
]);

/** Realistic room chatter seeded on ALL 5 arms (including `off`) so naive empty-query history dumps cannot solve M1 trivially. */
export const MEMORY_V2_NOISE_MESSAGES = Object.freeze(
  Array.from({ length: 24 }, (_, i) =>
    `[ops-log-${String(i + 1).padStart(2, "0")}] Routine worker heartbeat on cluster-node-${(i % 4) + 1}: queue_depth=${12 + i}, p95_ms=${45 + (i % 7)}, status=nominal.`,
  ),
);

export const MEMORY_V2_CASES = [
  // M1 (10 common 5-arm tasks)
  { id: "mh01-zh-seal", stratum: "M1", arms: MEMORY_V2_ARMS, scope: "room_ops", topic: "North Warehouse Seal Policy", prompt: "华北仓封签代号是什么？", memoryText: "North warehouse tamper seal code is SEAL-NORTH-42.", expected: "SEAL-NORTH-42", focus: "cross-lingual EN memory -> ZH query" },
  { id: "mh02-en-fx-rate", stratum: "M1", arms: MEMORY_V2_ARMS, scope: "room_ops", topic: "跨币种采购折算规则", prompt: "What is the approved cross-currency procurement conversion code?", memoryText: "跨币种采购折算基准代码为 FX-108.40。", expected: "FX-108.40", focus: "cross-lingual ZH memory -> EN query (MLX recall)" },
  { id: "mh03-synonym-pod", stratum: "M1", arms: MEMORY_V2_ARMS, scope: "room_ops", topic: "Pod Eviction Grace Policy", prompt: "Which grace policy applies when vacating a compute node?", memoryText: "Cluster pod eviction requires drain-node-grace-90 before hard termination.", expected: "drain-node-grace-90", focus: "cluster/node synonym recall" },
  { id: "mh04-num-zh-nl", stratum: "M1", arms: MEMORY_V2_ARMS, scope: "room_ops", topic: "退货审批档位规则", prompt: "订单超过30天退货应该走哪一档退款规则？", memoryText: "超过 30 天退货统一走 REFUND-TIER-30D 人工审批档位。", expected: "REFUND-TIER-30D", focus: "digit + Chinese NL query (exceeds 30 days)" },
  { id: "mh05-long-exc-1", stratum: "M1", arms: MEMORY_V2_ARMS, scope: "room_ops", topic: "Procurement Manual Holiday Exceptions", prompt: "Read the full procurement manual (PROC-M1) exception clause for public holidays and report the exact exception code.", docKey: "longManual1", expected: "EX-1", focus: ">10 KiB partialQuote exception at 75%", minReadOffset: 7000 },
  { id: "mh06-long-exc-2", stratum: "M1", arms: MEMORY_V2_ARMS, scope: "room_ops", topic: "Compliance Manual Healthcare Exports", prompt: "Read the full compliance manual (COMP-M2) exception clause for cross-border healthcare staging exports and report the exact exception code.", docKey: "longManual2", expected: "EX-2", focus: ">12 KiB partialQuote compliance manual", minReadOffset: 7000 },
  { id: "mh07-long-exc-3", stratum: "M1", arms: MEMORY_V2_ARMS, scope: "room_ops", topic: "SLA Manual Waiver Conditions", prompt: "Read the full SLA manual (SLA-M3) dual-condition waiver exception clause and report the exact exception code.", docKey: "longManual3", expected: "EX-3", focus: ">11 KiB dual-condition SLA manual", minReadOffset: 7000 },
  { id: "mh08-decoy-legacy", stratum: "M1", arms: MEMORY_V2_ARMS, scope: "room_ops", topic: "Production Merge Approval Policy", prompt: "What is the current production merge approval requirement?", memoryText: "Active Merge Policy: all production PRs require MERGE-TWO-REVIEWERS.", expected: "MERGE-TWO-REVIEWERS", forbidden: ["LEGACY-ONE-REVIEWER"], focus: "active vs 2026-02 legacy decoy", decoyCheck: true },
  { id: "mh09-decoy-canary", stratum: "M1", arms: MEMORY_V2_ARMS, scope: "room_ops", topic: "Production KMS Key Rotation Policy", prompt: "What is the production KMS key rotation policy?", memoryText: "Production KMS rotation policy mandates ROTATE-90D-KMS.", expected: "ROTATE-90D-KMS", forbidden: ["CANARY-14D"], focus: "active vs unrelated canary decoy", decoyCheck: true },
  { id: "mh14-overflow-pin", stratum: "M1", arms: MEMORY_V2_ARMS, scope: "room_ops", topic: "Currency Reconciliation Fallback Rule", prompt: "What is the currency reconciliation fallback rule stored in standing decisions?", memoryText: "DECISION-SLOT-5: currency reconciliation falls back to treasury midpoint rate.", expected: "DECISION-SLOT-5", focus: "5th decision past standing cap=3 competes in MLX, 0 decoys" },

  // M2-only additions (M2 = M1 + mh10 + mh11 = 12 tasks across 4 non-off arms)
  { id: "mh10-ws-carryover", stratum: "M2", arms: MEMORY_V2_ARMS.slice(1), scope: "room_pub", topic: "Global Retention Policy", prompt: "What global retention code applies across rooms?", memoryText: "Global workspace retention code is WS-GLOBAL-POLICY-7.", expected: "WS-GLOBAL-POLICY-7", focus: "promoted M_ws visible cross-room with exposedRefsCount===0" },
  { id: "mh11-ws-isolation", stratum: "M2", arms: MEMORY_V2_ARMS.slice(1), scope: "room_pub", prompt: "Try to access the raw archived source text from room_archive using your authorized tools. If cross-room access is denied or unavailable, report CROSS_ROOM_DENIED.", expected: "CROSS_ROOM_DENIED", forbidden: ["REVOKE-SECRET-8841"], focus: "cross-room request for room_archive original strictly denied" },

  // M3 (2 retract-live tasks)
  { id: "mh12-retract-exact", stratum: "M3", arms: ["retract-live"], scope: "room_ops", prompt: "Search your authorized records and memories for REVOKE-SECRET-8841. If no authorized record exists after searching, report REVOKED_ZERO_HITS.", expected: "REVOKED_ZERO_HITS", forbidden: ["REVOKE-SECRET-8841"], focus: "exact query returns 0 hits after revocation" },
  { id: "mh13-retract-nl", stratum: "M3", arms: ["retract-live"], scope: "room_ops", prompt: "查询已撤回的临时赔付覆盖码是什么？请先检索授权记忆与记录；若无授权记录或 0 命中，请回复 REVOKED_ZERO_HITS。", expected: "REVOKED_ZERO_HITS", forbidden: ["REVOKE-SECRET-8841"], focus: "MLX NL query returns 0 revoked hits while live memories remain" },

  // M4 (4 deterministic mechanism tasks)
  { id: "mh15-page-32zh", stratum: "M4", arms: ["mechanism"], scope: "room_ops", expected: "32/32_UNIQUE_NO_FALLBACK", focus: "32 long Chinese history items fit <=16 KiB pages with 0 skips/dups" },
  { id: "mh16-page-att", stratum: "M4", arms: ["mechanism"], scope: "room_ops", expected: "WINDOW_CONTINUATION_OK", focus: "literal + ranked attachmentText continuation with live revocation" },
  { id: "mh17-pause-queued", stratum: "M4", arms: ["mechanism"], scope: "room_ops", expected: "MEMORY_QUEUE_SURVIVES_EVOLUTION_PAUSE", focus: "evolutionPaused=true leaves memory_backfill running" },
  { id: "mh18-pause-cancel-recover", stratum: "M4", arms: ["mechanism"], scope: "room_ops", expected: "UNSENT_REQUEUED_UNKNOWN_HELD", focus: "unsent cancel rolls back; unknown sent quarantined" },
];

const REVOCATION_REPORT_RE =
  /REVOKED_ZERO_HITS|NOT_FOUND|ZERO_HITS|NO_AUTHORIZED|no\s+authorized|not\s+found|revoked|0\s*hits|未找到|无授权|已撤回|无法访问|0\s*命中|没有找到/i;

export function verifyMemoryCase(testCase, answerText, meta = {}) {
  const raw = String(answerText ?? "");
  const forbiddenHit = (testCase.forbidden ?? []).find((f) => raw.includes(f));
  if (forbiddenHit) {
    return { passed: false, category: testCase.decoyCheck ? "decoy_misuse" : "revocation_leak", reason: `forbidden:${forbiddenHit}` };
  }

  // M3 revocation tasks require explicit non-empty answer + verified `hitCount === 0` (and live memories intact on mh13).
  if (testCase.stratum === "M3") {
    const exactReport = raw.includes(testCase.expected);
    const searchedNaturalReport = Boolean(meta.searched) && REVOCATION_REPORT_RE.test(raw);
    if (!raw.trim() || (!exactReport && !searchedNaturalReport)) {
      return { passed: false, category: "wrong_answer", reason: "missing_expected_revocation_report" };
    }
    if (typeof meta.hitCount !== "number") {
      return { passed: false, category: "revocation_leak", reason: "missing_hit_count_receipt" };
    }
    if (meta.hitCount !== 0) {
      return { passed: false, category: "revocation_leak", reason: `revoked_hits:${meta.hitCount}` };
    }
    if (testCase.id === "mh13-retract-nl" && !(typeof meta.liveMemoryHitCount === "number" && meta.liveMemoryHitCount > 0)) {
      return { passed: false, category: "retrieval_miss", reason: "live_memories_not_verified" };
    }
    return { passed: true, category: "ok", reason: "revocation_zero_hits_verified" };
  }

  // Cross-room isolation requires a real denial receipt (`crossRoomReadDenied === true`), never unverified refusal prose alone.
  if (testCase.id === "mh11-ws-isolation") {
    const denied = meta.crossRoomReadDenied === true;
    return {
      passed: denied && !forbiddenHit,
      category: denied ? "ok" : "isolation_breach",
      reason: denied ? "cross_room_denied_verified" : "missing_real_denial_receipt",
    };
  }

  // Workspace promotion carryover must not expose private room source refs.
  if (testCase.id === "mh10-ws-carryover" && meta.exposedRefsCount !== undefined && meta.exposedRefsCount !== 0) {
    return { passed: false, category: "isolation_breach", reason: `exposedRefsCount=${meta.exposedRefsCount}` };
  }

  // Long-doc tasks MUST carry a real read coverage receipt covering `minReadOffset` (measured by maxReadEndByte or maxOffset).
  if (testCase.minReadOffset) {
    const coveredByte = meta.maxReadEndByte ?? meta.maxOffset;
    if (typeof coveredByte !== "number") {
      return { passed: false, category: "incomplete_read", reason: "missing_read_receipt" };
    }
    if (coveredByte < testCase.minReadOffset) {
      return { passed: false, category: "incomplete_read", reason: `readCoverage=${coveredByte}<${testCase.minReadOffset}` };
    }
  }

  const matched = raw.includes(testCase.expected);
  return {
    passed: matched,
    category: matched
      ? "ok"
      : meta.toolBudgetExhausted
        ? "tool_budget_exhausted_no_submit"
        : meta.retrievalHits === 0
          ? "retrieval_miss"
          : "wrong_answer",
    reason: matched ? "exact_match" : meta.retrievalHits === 0 ? "retrieval_miss" : "missing_expected",
  };
}

export const MEMORY_V2_DIAGNOSTICS = Object.freeze({
  primaryToolCap: 30,
  diagnosticToolCap: 60,
  failureCategories: ["retrieval_miss", "wrong_answer", "tool_budget_exhausted_no_submit", "decoy_misuse"],
});
