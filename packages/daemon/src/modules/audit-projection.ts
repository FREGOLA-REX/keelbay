import { isUtf8 } from "node:buffer";
import {
  isStepOutput,
  type AuditCandidateConsensus,
  type AuditCandidateProjection,
  type AuditOrdinaryConsumer,
  type AuditProjection,
  type AuditReleaseSummary,
  type AuditSeatVerdict,
  type AuditTraceSummary,
  type SeatVerdictStatus,
  type WorkSummary,
} from "@keelbay/core";
import { z } from "zod";
import { id, requireThat, type Host } from "./host.js";
import { active, type Attempt, type Evidence, type Step, type Work } from "./model.js";
import { digest, hashOf, originalSize, type Publications } from "./publications.js";
import { sanitizeTraceSummary } from "./trace-graph.js";
import type { WorkAccess } from "./work-access.js";
import type { WorkAcceptance } from "./work-acceptance.js";
import type { WorkReleases } from "./work-releases.js";
import { markedSubjects, sameOutput } from "./work-review.js";
import type { WorkViews } from "./work-views.js";

export type {
  AuditCandidateConsensus,
  AuditCandidateProjection,
  AuditOrdinaryConsumer,
  AuditProjection,
  AuditReleaseSummary,
  AuditSeatVerdict,
  AuditTraceSummary,
  SeatVerdictStatus,
};

export const MAX_AUDIT_MARKDOWN_LINES = 220;
export const MAX_AUDIT_MARKDOWN_BYTES = 18 * 1024;
/** supply-check: Agent MCP pre-commit ceiling keeps total JSON envelope strictly <= 14 KiB (within MCP 16 KiB guardrail). */
export const AGENT_AUDIT_MARKDOWN_BYTES = 12 * 1024;

const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const BEARER_SECRET_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const AUTH_BASIC_HEADER_RE = /\b(Authorization\s*[:=]\s*Basic\s+)[^\s,;]+/gi;
const BASIC_CANDIDATE_RE = /\bBasic\s+([A-Za-z0-9+/]{8,}={0,2})(?![A-Za-z0-9+/=_-])/gi;
const DIGEST_AUTH_RE = /\b((?:Authorization\s*[:=]\s*)?Digest\s+)(?:[A-Za-z0-9_-]+\s*=\s*(?:"[^"]*"|[^\s,;]+)(?:\s*,\s*)?)+/gi;
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi;
const RAW_UUID_RE = /(?<![0-9a-z_])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-z_])/gi;
const PRINTABLE_USER_PASS_RE = /^[\x20-\x7e]+:[\x20-\x7e]*$/;
const JWT_SECRET_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const PROVIDER_KEY_RE = /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|AIza[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/g;
const KV_SECRET_RE =
  /(^|[^A-Za-z0-9_.-])(['"`]?)([A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|session[_-]?token|owner[_-]?key|private[_-]?key|client[_-]?secret|secret[_-]?key|password|passwd|token|secret))\2(\s*[:=]\s*)(?:("(?:[^"\\]|\\[\s\S]){4,}")|('(?:[^'\\]|\\[\s\S]){4,}')|(`(?:[^`\\]|\\[\s\S]){4,}`)|([^\s,;"'`{}\[\]()<>]{8,}))/gi;

function isBase64UserPass(token: string): boolean {
  if (!/^[A-Za-z0-9+/]+=*$/.test(token) || token.length % 4 !== 0) return false;
  try {
    const decoded = Buffer.from(token, "base64").toString("utf8");
    return PRINTABLE_USER_PASS_RE.test(decoded);
  } catch {
    return false;
  }
}

/**
 * SEC-01=0 defensive scrubber for exported read-only Audit Markdown snapshots:
 * strips internal protocol headers/UUID work wrappers/access refs via `sanitizeTraceSummary`
 * and redacts credential-like tokens (PEM, Bearer, Basic, Digest, JWT, AWS, sk-live/proj,
 * ghp, URL userinfo, bare KV secrets, and raw UUIDs — while preserving ordinary English prose
 * such as "Basic validation.", "Basic TypeScript check passed.", "Basic multi-host review passed.")
 * so offline/Codex snapshots never carry raw secrets.
 */
export function redactAuditText(raw: string, maxLen = 160): string {
  if (!raw) return "";
  const scrubbed = raw
    .replace(PEM_PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]")
    .replace(BEARER_SECRET_RE, "Bearer [REDACTED]")
    .replace(AUTH_BASIC_HEADER_RE, "$1[REDACTED]")
    .replace(BASIC_CANDIDATE_RE, (match, token: string) =>
      isBase64UserPass(token) || (/[A-Za-z]/.test(token) && /[0-9+=]/.test(token))
        ? "Basic [REDACTED]"
        : match,
    )
    .replace(DIGEST_AUTH_RE, "$1[REDACTED]")
    .replace(URL_USERINFO_RE, "$1[REDACTED]@")
    .replace(JWT_SECRET_RE, "[REDACTED]")
    .replace(PROVIDER_KEY_RE, "[REDACTED]")
    .replace(KV_SECRET_RE, (_match, lead: string, kq: string, key: string, sep: string, dq?: string, sq?: string, bq?: string) => {
      const prefix = `${lead}${kq}${key}${kq}${sep}`;
      if (dq) return `${prefix}"[REDACTED]"`;
      if (sq) return `${prefix}'[REDACTED]'`;
      if (bq) return `${prefix}\`[REDACTED]\``;
      return `${prefix}[REDACTED]`;
    });
  // v1.1.1-check: Scrub raw UUIDs BEFORE clipping so a clip boundary can never leave a partial UUID prefix.
  return sanitizeTraceSummary(scrubbed.replace(RAW_UUID_RE, "[REDACTED_ID]").replace(/\s+/g, " "), maxLen);
}

function formatAuditRef(ref: string): string {
  const m = /^output:[^/]+\/(.+)$/.exec(ref);
  if (m) return `item:${redactAuditText(m[1]!, 80)}`;
  return redactAuditText(ref, 80);
}

function trimLineToUtf8Bytes(line: string, maxBytes: number): string {
  if (Buffer.byteLength(line, "utf8") <= maxBytes) return line;
  let lo = 0;
  let hi = line.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    let end = mid;
    if (end > 0) {
      const code = line.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    if (Buffer.byteLength(line.slice(0, end), "utf8") <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  let end = lo;
  if (end > 0) {
    const code = line.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return line.slice(0, end);
}

export const auditProjectionSchema = z.strictObject({
  workId: id,
  format: z.enum(["json", "markdown", "both"]).optional(),
});

/** Deterministic candidate fingerprint strictly binding `(producerAttemptId, sorted item hashes)`. */
function computeCandidateDigest(producerAttempt: Attempt | undefined): string | null {
  if (!producerAttempt?.items?.length) return null;
  const pairs = producerAttempt.items
    .map((item) => [item.ref, hashOf(item)] as const)
    .sort((a, b) => a[0].localeCompare(b[0]));
  return digest(["candidate_digest/v1", producerAttempt.id, pairs]);
}

function computeScopeDigest(producerAttemptId: string, items: Evidence[]): string | null {
  if (!items.length) return null;
  const pairs = items
    .map((item) => [item.ref, hashOf(item)] as const)
    .sort((a, b) => a[0].localeCompare(b[0]));
  return digest(["candidate_digest/v1", producerAttemptId, pairs]);
}

function historicalProducerDigest(inputs: Evidence[]): string | null {
  if (!inputs.length) return null;
  const firstRef = inputs[0]!.ref;
  const slash = firstRef.indexOf("/");
  const producerAttemptId = firstRef.startsWith("output:") && slash > 7 ? firstRef.slice(7, slash) : "";
  if (!producerAttemptId) return null;
  return computeScopeDigest(producerAttemptId, inputs);
}

/** Matches `work-feedback.ts:106` — every output on a review attempt stamps the same disclosure boundary. */
function feedbackSources(review: Attempt): string[] {
  return [...new Set(review.items?.flatMap((item) => item.resources ?? []) ?? [])];
}

function derivePendingSeatStatus(
  rStepStatus: string | undefined,
  activeAttempt: Attempt | undefined,
  deliveryState: string | undefined,
  producerHasOutput: boolean,
): SeatVerdictStatus {
  if (!producerHasOutput || rStepStatus === "waiting") return "waiting_upstream";
  if (
    activeAttempt &&
    (deliveryState === "submitted" ||
      deliveryState === "dispatching" ||
      deliveryState === "queued" ||
      deliveryState === "uncertain" ||
      rStepStatus === "awaiting_submission" ||
      rStepStatus === "assignment_sent" ||
      rStepStatus === "dispatching" ||
      rStepStatus === "queued")
  ) {
    return "in_review";
  }
  return "not_started";
}

function classifyProducerVerdict(
  ra: Attempt,
  scopedCRs: NonNullable<Attempt["changeRequests"]>,
  scopedAtts: NonNullable<Attempt["attestations"]>,
  targetRefs: string[],
  isRequiredReview: boolean,
  pendingStatus: SeatVerdictStatus = "pending",
): SeatVerdictStatus {
  if (!ra.items) return pendingStatus;
  if (ra.reviewGap || scopedAtts.some((att) => att.verdict === "gap")) return "gap";
  // Preserve the reviewer's original needs_changes decision even when owner applies overrideChanges=true.
  if (scopedCRs.length > 0 || scopedAtts.some((att) => att.verdict === "needs_changes")) {
    return "changes_requested";
  }
  if (scopedAtts.length > 0 && targetRefs.every((ref) => scopedAtts.some((att) => att.ref === ref && att.verdict === "confirmed"))) {
    return "confirmed";
  }
  // If reviewer lodged changeRequests on another producer and did not attest this producer's target,
  // mark as unmentioned rather than silently confirmed.
  if ((ra.changeRequests?.length ?? 0) > 0) {
    return "unmentioned";
  }
  if (scopedAtts.some((att) => att.verdict === "confirmed")) return "confirmed";
  // Legacy explicit empty changeRequests: [] on a required review step is an explicit clear decision.
  if (isRequiredReview && ra.changeRequests !== undefined && ra.changeRequests.length === 0) {
    return "confirmed";
  }
  return pendingStatus;
}

/** Deterministic, bloat-guarded read-only Markdown snapshot (strictly `<= maxLines` [default 220] AND `<= maxBytes` [default 18 KiB], SEC-01=0). */
export function renderAuditProjectionMarkdown(
  projection: Omit<AuditProjection, "markdown" | "markdownBytes" | "markdownLines" | "markdownTruncated">,
  maxLines = MAX_AUDIT_MARKDOWN_LINES,
  maxBytes = MAX_AUDIT_MARKDOWN_BYTES,
  workObjective?: string,
): string {
  const capLines = Math.max(12, Math.min(MAX_AUDIT_MARKDOWN_LINES, maxLines));
  const capBytes = Math.max(1024, Math.min(MAX_AUDIT_MARKDOWN_BYTES, maxBytes));
  const decisionText = projection.userDecision ? ` | **userDecision**: \`${projection.userDecision}\`` : "";
  const suspendedTag = projection.acceptanceStatus === "suspended" ? " (suspended)" : "";
  const acceptanceIdTag = projection.acceptanceId ? ` (\`${projection.acceptanceId}\`)` : "";
  const headingRev = projection.revision > 1 ? ` (rev ${projection.revision})` : "";
  const consensusSet = [...new Set(projection.candidates.map((c) => c.consensus))];
  const overallConsensus = consensusSet.length ? consensusSet.join(", ") : "none";
  const cleanObjective = workObjective ? redactAuditText(workObjective, 140) : "";

  // ux-polish + W11-DEFECT-01: Human-first executive summary & candidate consensus right at the top,
  // with machine-auditable provenance metadata in `## Provenance` (minimal provenance reserved on truncation;
  // query `keelbay_audit_projection` JSON for unbounded traces/releases).
  const headerLines: string[] = [
    `# Audit Projection · ${projection.workId}${headingRev}`,
  ];
  if (cleanObjective) {
    headerLines.push(`> **Work**: ${cleanObjective}`);
  }
  headerLines.push(
    `- **state**: \`${projection.state}\` | **consensus**: \`${overallConsensus}\` | **accepted**: \`${projection.accepted}\`${acceptanceIdTag}${suspendedTag} | **nextActor**: \`${projection.nextActor}\`${decisionText}`,
    "",
  );

  const candidateLines: string[] = [];
  for (const cand of projection.candidates) {
    const stepHeadline = cand.producerStepTitle
      ? ` — ${redactAuditText(cand.producerStepTitle, 80)}`
      : "";
    candidateLines.push(
      `## Candidate \`${cand.producerStepId}\`${stepHeadline} — consensus: \`${cand.consensus}\``,
    );
    if (cand.items.length) {
      candidateLines.push(
        `- **outputs**: ${cand.items
          .map((i) =>
            i.folded || !i.contentHash
              ? `\`${redactAuditText(i.name, 80)}\` (folded)`
              : `\`${redactAuditText(i.name, 80)}\` (\`${i.contentHash.slice(0, 12)}\`)`,
          )
          .join(", ")}`,
      );
    }
    if (cand.currentVerdicts.length === 0) {
      const note =
        cand.consensus === "accepted_without_review"
          ? "accepted by owner without a review seat"
          : "no review seat assigned (unreviewed)";
      candidateLines.push(`- **currentVerdicts (0)**: ${note}`);
    } else {
      candidateLines.push(`- **currentVerdicts (${cand.currentVerdicts.length})**:`);
      for (const v of cand.currentVerdicts) {
        if (v.blindRedacted) {
          candidateLines.push(`  - \`${v.reviewStepId}\`: **pending** [blind seat redacted] (scope=none, digest=\`none\`, stale=false)`);
          continue;
        }
        const alias = v.reviewerAlias ? `@${redactAuditText(v.reviewerAlias, 48)}` : v.reviewerSessionId;
        const digestShort = v.attestedCandidateDigest ? v.attestedCandidateDigest.slice(0, 12) : "none";
        const overrideTag = v.overrideChanges ? " [OWNER OVERRIDE: changes overruled; work may proceed]" : "";
        const crossBlockTag = v.workBlockedByOtherCandidate ? " [work blocked by sibling candidate]" : "";
        const redactTag = v.detailsRedacted ? " [private details withheld]" : "";
        candidateLines.push(
          `  - \`${v.reviewStepId}\` (${alias}): **${v.status}**${overrideTag}${crossBlockTag}${redactTag} (scope=${v.scopeCoverage}, digest=\`${digestShort}\`, stale=false)`,
        );
        if (v.overrideChanges && !v.detailsRedacted) {
          candidateLines.push(
            `    - ownerOverride: ${v.overrideReason ? redactAuditText(v.overrideReason, 160) : "owner overruled reviewer changeRequests"}`,
          );
        }
        if (v.reviewGap) candidateLines.push(`    - gap: ${redactAuditText(v.reviewGap, 160)}`);
        for (const cr of v.changeRequests) {
          candidateLines.push(`    - changeRequest \`${formatAuditRef(cr.ref)}\`: ${redactAuditText(cr.reason, 160)}`);
        }
      }
    }
    if (cand.ordinaryConsumers.length) {
      candidateLines.push(
        `- **ordinaryConsumers (non-review)**: ${cand.ordinaryConsumers.map((c) => `\`${c.stepId}\` (${c.role}, status=${c.status})`).join(", ")}`,
      );
    }
    if (cand.historicalVerdicts.length) {
      candidateLines.push(`- **historicalVerdicts (stale / superseded)**: ${cand.historicalVerdicts.length}`);
      for (const hv of cand.historicalVerdicts.slice(-6)) {
        const digestShort = hv.attestedCandidateDigest ? hv.attestedCandidateDigest.slice(0, 12) : "none";
        candidateLines.push(`  - [STALE] \`${hv.reviewStepId}\` attempt \`${hv.reviewAttemptId ?? "-"}\`: ${hv.status} (oldDigest=\`${digestShort}\`)`);
      }
    }
    candidateLines.push("");
  }

  // Machine-auditable provenance section (bounded trace/release preview in Markdown; full set in JSON).
  const minProvenanceLines: string[] = [
    "## Provenance",
    `- **derivedOnly**: true (read-only projection; zero writable board state; SEC-01=0)`,
    `- **roomId**: \`${projection.roomId}\` | **control**: \`${projection.control}\` | **policyEpoch**: \`${projection.policyEpoch}\` | **observedAt**: \`${projection.observedAt}\``,
  ];
  const provenanceLines: string[] = [...minProvenanceLines];
  if (projection.traceSummary) {
    const ts = projection.traceSummary;
    const traces = ts.traceIds.length ? ts.traceIds.slice(0, 6).map((t) => `\`${t}\``).join(", ") : "none";
    provenanceLines.push(
      `- **traceGraph**: status=\`${ts.workStatus}\` | traces=${traces} | releases=${ts.activeReleaseCount} active / ${ts.withdrawnReleaseCount} withdrawn`,
    );
  }
  if (projection.releases?.length) {
    provenanceLines.push(
      `- **releases (${projection.releases.length})**: ${projection.releases
        .slice(0, 8)
        .map((r) => `\`${r.releaseId.slice(0, 12)}\`→\`${r.targetRoomId}\` (${r.status}, rev ${r.workRevision})`)
        .join(", ")}`,
    );
  }
  for (const cand of projection.candidates) {
    provenanceLines.push(
      `- **candidate \`${cand.producerStepId}\`**: producerAttempt=\`${cand.producerAttemptId ?? "none"}\` | candidateDigest=\`${cand.candidateDigest ?? "none"}\` | coverage=${cand.coverage.coveredItems}/${cand.coverage.totalItems}`,
    );
  }
  provenanceLines.push("");

  // Enforce BOTH hard caps deterministically: <= capLines (220) AND <= capBytes (18 KiB UTF-8),
  // reserving head summary + minimal `## Provenance` tail so candidate overflow only truncates middle details.
  const allLines = [...headerLines, ...candidateLines, ...provenanceLines];
  const full = allLines.join("\n");
  if (allLines.length <= capLines && Buffer.byteLength(full, "utf8") <= capBytes) {
    return full;
  }

  const noticeTemplate = (omitted: number) =>
    `... [truncated: ${omitted} lines omitted (cap ${capLines} lines / ${capBytes} B); query keelbay_audit_projection JSON for full details]`;
  const bodyLines = [...headerLines, ...candidateLines];
  const reservedTailLines = ["", ...minProvenanceLines];
  const reservedTailBytes = Buffer.byteLength(reservedTailLines.join("\n"), "utf8");
  const reservedNoticeBytes = Buffer.byteLength(noticeTemplate(Math.max(allLines.length, 9999)), "utf8") + 1;
  const maxBodyLines = Math.max(1, capLines - 1 - reservedTailLines.length);
  const bodyBudgetBytes = Math.max(64, capBytes - reservedNoticeBytes - reservedTailBytes - 1);
  const kept: string[] = [];
  let usedBytes = 0;

  for (let i = 0; i < bodyLines.length && kept.length < maxBodyLines; i += 1) {
    const line = bodyLines[i]!;
    const sep = kept.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (usedBytes + sep + lineBytes <= bodyBudgetBytes) {
      kept.push(line);
      usedBytes += sep + lineBytes;
    } else if (kept.length === 0) {
      const clipped = trimLineToUtf8Bytes(line, bodyBudgetBytes);
      kept.push(clipped);
      usedBytes += Buffer.byteLength(clipped, "utf8");
      break;
    } else {
      break;
    }
  }
  const omitted = Math.max(1, allLines.length - kept.length - minProvenanceLines.length);
  kept.push(...reservedTailLines, noticeTemplate(omitted));
  const out = kept.join("\n");
  return Buffer.byteLength(out, "utf8") <= capBytes ? out : trimLineToUtf8Bytes(out, capBytes);
}

export class AuditProjectionService {
  constructor(
    private readonly host: Host,
    private readonly works: Map<string, Work>,
    private readonly access: WorkAccess,
    private readonly views: WorkViews,
    private readonly publications: Publications,
    private readonly acceptance: WorkAcceptance,
    private readonly releases?: WorkReleases,
  ) {}

  project(actor: string, input: z.output<typeof auditProjectionSchema>): AuditProjection {
    return this.host.withinRead(() => {
      const w = this.works.get(input.workId);
      requireThat(w && this.access.canReadWork(actor, w), "unavailable", 404);
      const isPrivileged = actor === "user" || this.access.owns(actor, w);
      const rules = this.access.rules(w);
      // Single authoritative per-actor progress, blind-reader state, acceptance validity, userDecision,
      // and nextActor from WorkViews.audienceProgress (contract-check / contract-check / MCA-B2V2-P1-1).
      const audience = this.views.audienceProgress(actor, w);
      const fullProgress = this.views.deriveForWork(w);
      const stepStatusById = new Map(fullProgress.steps.map((s) => [s.step.id, s.status]));
      const accepted = audience.effectiveAccepted;
      const latestReuse = new Map(w.reuse?.map((r) => [r.attemptId, r]));

      type ReviewEdgeBinding = {
        step: Step;
        required: boolean;
        targetItemNames: Set<string>;
      };
      const reviewSeatsByProducer = new Map<string, ReviewEdgeBinding[]>();
      const ordinaryConsumersByProducer = new Map<string, Array<{ step: Step; role: "background_context" | "ordinary_consumer" }>>();
      const pureReviewSeatIds = new Set<string>();

      for (const step of w.steps) {
        const allEdges = rules?.inputs(w, step) ?? [];
        const marked = markedSubjects(allEdges);
        const byProducer = new Map<string, typeof allEdges>();
        for (const edge of allEdges) {
          let list = byProducer.get(edge.stepId);
          if (!list) byProducer.set(edge.stepId, (list = []));
          list.push(edge);
        }
        const stepAttempts = w.attempts.filter((a) => a.stepId === step.id);

        for (const [pid, edges] of byProducer) {
          const markedForPid = marked ? edges.filter((e) => e.review !== undefined) : undefined;
          const isRequiredReviewForPid = Boolean(
            step.requireInputReview && (marked ? (markedForPid?.length ?? 0) > 0 : edges.length > 0),
          );
          const explicitReviewAttemptsOnPid = stepAttempts.some((a) => {
            const pRefs = new Set(
              a.inputs.filter((i) => isStepOutput(i) && i.manifest?.producer?.stepId === pid).map((i) => i.ref),
            );
            if (!pRefs.size) return false;
            return (
              Boolean(a.reviewGap && step.requireInputReview) ||
              Boolean(a.changeRequests?.some((cr) => pRefs.has(cr.ref))) ||
              Boolean(a.attestations?.some((att) => pRefs.has(att.ref)))
            );
          });

          if (isRequiredReviewForPid || explicitReviewAttemptsOnPid) {
            const targetItemNames = new Set(
              (markedForPid && markedForPid.length > 0 ? markedForPid : edges).map((e) => e.item),
            );
            let list = reviewSeatsByProducer.get(pid);
            if (!list) reviewSeatsByProducer.set(pid, (list = []));
            list.push({ step, required: isRequiredReviewForPid, targetItemNames });
            if (isRequiredReviewForPid) pureReviewSeatIds.add(step.id);
          } else {
            let list = ordinaryConsumersByProducer.get(pid);
            if (!list) ordinaryConsumersByProducer.set(pid, (list = []));
            list.push({
              step,
              role: step.requireInputReview && marked ? "background_context" : "ordinary_consumer",
            });
          }
        }
      }

      const actorCanSeeProducerStep = (pStep: Step): boolean => {
        if (isPrivileged) return true;
        if (pStep.assignee.sessionId === actor) return true;
        const seats = reviewSeatsByProducer.get(pStep.id) ?? [];
        if (seats.some((b) => b.step.assignee.sessionId === actor)) return true;
        const consumers = ordinaryConsumersByProducer.get(pStep.id) ?? [];
        if (consumers.some((c) => c.step.assignee.sessionId === actor)) return true;
        return false;
      };

      const producerSteps = w.steps.filter(
        (s) => (reviewSeatsByProducer.has(s.id) || !pureReviewSeatIds.has(s.id)) && actorCanSeeProducerStep(s),
      );

      const candidates: AuditCandidateProjection[] = producerSteps.map((pStep) => {
        const pAttempt = active(w, pStep);
        const currentItems = pAttempt?.items ?? [];
        const currentDigest = computeCandidateDigest(pAttempt);
        const currentOutputsByRef = new Map(currentItems.map((item) => [item.ref, { item, hash: hashOf(item) }]));

        const resolveToLiveItem = (ra: Attempt, inputRef: string): Evidence | undefined => {
          const idx = ra.inputs.findIndex((i) => i.ref === inputRef);
          const inp = ra.inputs[idx];
          if (!inp || !isStepOutput(inp) || inp.manifest?.producer?.stepId !== pStep.id) return undefined;
          const reuse = latestReuse.get(ra.id);
          const mappedRef = reuse?.state === "valid" && reuse.previous[idx] === inputRef ? reuse.current[idx] : inputRef;
          const live = mappedRef ? currentOutputsByRef.get(mappedRef) : undefined;
          if (live && live.item.name === inp.name && live.hash === hashOf(inp)) return live.item;
          return undefined;
        };

        const actorBoundLiveRefs = new Set<string>();
        if (!isPrivileged) {
          for (const ra of w.attempts) {
            if (!this.access.canReadAttempt(actor, w, ra)) continue;
            for (const inp of ra.inputs) {
              const live = resolveToLiveItem(ra, inp.ref);
              if (live) actorBoundLiveRefs.add(live.ref);
            }
          }
        }

        // Strict output visibility guard (ui-check / UX-B2-04):
        // NEVER short-circuit `canReadOutputItem` with `|| allowedParents(empty)` and NEVER leak `contentHash` on folded items!
        const items = currentItems.map((item) => {
          const actorReadable =
            isPrivileged ||
            (pAttempt ? this.access.canReadOutputItem(actor, w, pAttempt, item) : false) ||
            (actorBoundLiveRefs.has(item.ref) && this.host.allowedParents(actor, item.resources ?? [], w.roomId));
          const readable = this.publications.available(item) && actorReadable;
          return readable
            ? {
                ref: item.ref,
                name: item.file?.name ?? item.name,
                contentHash: hashOf(item),
              }
            : {
                ref: item.ref,
                name: "revoked_or_unavailable",
                folded: true as const,
              };
        });

        const foldedRefSet = new Set(items.filter((i) => i.folded).map((i) => i.ref));
        const seatBindings = reviewSeatsByProducer.get(pStep.id) ?? [];
        const currentVerdicts: AuditSeatVerdict[] = [];
        const historicalVerdicts: AuditSeatVerdict[] = [];
        const coveredConfirmedLiveRefs = new Set<string>();

        for (const binding of seatBindings) {
          const rStep = binding.step;
          // Blind seat isolation (ui-check): non-owner peer actors NEVER observe another blind seat's verdict,
          // digest, coverage, or historical submissions before unsealing, nor may it fold into `consensus`/`coverage`/`markdown`!
          const blindRedacted = rStep.reviewMode === "blind" && !isPrivileged && rStep.assignee.sessionId !== actor;
          if (blindRedacted) {
            currentVerdicts.push({
              reviewStepId: rStep.id,
              reviewStepTitle: rStep.title,
              reviewerSessionId: rStep.assignee.sessionId,
              status: "pending",
              scopeCoverage: "none",
              reviewedRefs: [],
              attestedCandidateDigest: null,
              stale: false,
              blindRedacted: true,
              changeRequests: [],
            });
            continue;
          }

          const rSession = this.host.bus.sessions.get(rStep.assignee.sessionId);
          const allStepAttempts = w.attempts.filter((a) => a.stepId === rStep.id);
          const activeAttempt = active(w, rStep);
          const allEdgesOfR = rules?.inputs(w, rStep) ?? [];
          const markedOfR = markedSubjects(allEdgesOfR);

          let matchedCurrent = false;
          for (const ra of allStepAttempts) {
            const allProducerInputs = ra.inputs.filter(
              (i) => isStepOutput(i) && i.manifest?.producer?.stepId === pStep.id,
            );
            const scopedProducerInputs = allProducerInputs.filter((inp) => {
              if (markedOfR) {
                const isMarkedTarget = markedOfR.some((link) => sameOutput(link, inp));
                if (isMarkedTarget) return true;
                return (
                  Boolean(ra.changeRequests?.some((cr) => cr.ref === inp.ref)) ||
                  Boolean(ra.attestations?.some((att) => att.ref === inp.ref))
                );
              }
              return binding.targetItemNames.has(inp.name);
            });
            if (scopedProducerInputs.length === 0) continue;

            const scopedRefSet = new Set(scopedProducerInputs.map((i) => i.ref));
            const scopedCRs = (ra.changeRequests ?? []).filter((cr) => scopedRefSet.has(cr.ref));
            const scopedAtts = (ra.attestations ?? []).filter((att) => scopedRefSet.has(att.ref));
            const otherProducerCRs = (ra.changeRequests ?? []).filter((cr) => !scopedRefSet.has(cr.ref));

            const matchedLiveItems: Evidence[] = [];
            let allScopedMatchLive = Boolean(pAttempt) && scopedProducerInputs.length > 0;
            for (const inp of scopedProducerInputs) {
              const liveItem = resolveToLiveItem(ra, inp.ref);
              if (liveItem) matchedLiveItems.push(liveItem);
              else allScopedMatchLive = false;
            }

            const isCurrentAttempt = activeAttempt?.id === ra.id;
            const isFreshCurrent = isCurrentAttempt && allScopedMatchLive;
            const del = this.access.delivery(ra);
            const rStepStatus = stepStatusById.get(rStep.id);
            const pendingSeatStatus = derivePendingSeatStatus(
              rStepStatus,
              isCurrentAttempt ? ra : undefined,
              del?.state,
              Boolean(currentDigest),
            );
            const status = classifyProducerVerdict(
              ra,
              scopedCRs,
              scopedAtts,
              [...scopedRefSet],
              binding.required,
              pendingSeatStatus,
            );
            const coversAllLiveItems =
              isFreshCurrent &&
              currentItems.length > 0 &&
              currentItems.every((ci) => matchedLiveItems.some((m) => m.ref === ci.ref));
            const scopeCoverage: AuditSeatVerdict["scopeCoverage"] =
              !isFreshCurrent
                ? "none"
                : coversAllLiveItems
                  ? "full"
                  : matchedLiveItems.length > 0
                    ? "partial"
                    : "none";
            const isUnverdictedSeat =
              status === "pending" ||
              status === "in_review" ||
              status === "waiting_upstream" ||
              status === "not_started";
            const attDigest =
              isUnverdictedSeat
                ? null
                : isFreshCurrent
                  ? coversAllLiveItems
                    ? currentDigest
                    : pAttempt
                      ? computeScopeDigest(pAttempt.id, matchedLiveItems)
                      : null
                  : historicalProducerDigest(scopedProducerInputs);
            const scopedOverruled = Boolean(ra.review?.overrideChanges && status === "changes_requested");
            const workBlockedByOtherCandidate = Boolean(
              isFreshCurrent &&
                status === "confirmed" &&
                otherProducerCRs.length > 0 &&
                !ra.review?.overrideChanges,
            );

            // Cross-seat privacy guard (ui-check / UX-B2-04):
            // Non-owner workers can only read private reviewer prose (changeRequests reason/quote,
            // attestation notes, reviewGap, overrideReason) for their OWN authorized attempt (`canReadAttempt` +
            // `allowedParents(actor, feedbackSources(ra), w.roomId)` aligned with `work-feedback.ts:106`).
            const canReadPrivateDetails =
              isPrivileged ||
              (this.access.canReadAttempt(actor, w, ra) &&
                this.host.allowedParents(actor, feedbackSources(ra), w.roomId));

            // ux-check: Project bounded, SEC-01-scrubbed reviewer conclusion & readable outputs ONLY when authorized
            // (`!blindRedacted && canReadPrivateDetails`), so first-screen Delivery acceptance surfaces business
            // findings & limitations in 3 seconds without ever leaking concealed blind/private reviews.
            let conclusionSummary: string | undefined;
            const reviewOutputs: Array<{ ref: string; name: string; contentHash: string; byteSize: number }> = [];
            if (canReadPrivateDetails && ra.items?.length) {
              const summaryLines: string[] = [];
              const seenLines = new Set<string>();
              let totalChars = 0;
              const MAX_CONCLUSION_CHARS = 720;
              const pushRedactedText = (rawText: string) => {
                for (const rawLine of rawText.split(/\r?\n/u)) {
                  const trimmed = rawLine.trim().replace(/^#{1,6}\s+/, "");
                  if (!trimmed) continue;
                  const clean = redactAuditText(trimmed, 420);
                  if (!clean || seenLines.has(clean)) continue;
                  if (summaryLines.length >= 6 || totalChars + clean.length > MAX_CONCLUSION_CHARS) return;
                  seenLines.add(clean);
                  summaryLines.push(clean);
                  totalChars += clean.length + 1;
                }
              };
              for (const rItem of ra.items) {
                const readableOut =
                  this.publications.available(rItem) &&
                  (isPrivileged ||
                    (this.access.canReadOutputItem(actor, w, ra, rItem) &&
                      this.host.allowedParents(actor, rItem.resources ?? [], w.roomId)));
                if (!readableOut) continue;
                const size = originalSize(rItem);
                reviewOutputs.push({
                  ref: rItem.ref,
                  name: rItem.file?.name ?? rItem.name,
                  contentHash: hashOf(rItem),
                  byteSize: size,
                });
                let body = rItem.text ?? "";
                if (size <= 32 * 1024) {
                  try {
                    const buf = this.publications.bytes(rItem);
                    if (buf.byteLength <= 32 * 1024 && isUtf8(buf)) {
                      const utf = buf.toString("utf8").trim();
                      if (utf) body = utf;
                    }
                  } catch {
                    // keep inline text fallback
                  }
                }
                if (body) pushRedactedText(body);
              }
              if (!summaryLines.length) {
                for (const att of scopedAtts) {
                  if (att.note) pushRedactedText(att.note);
                }
              }
              if (summaryLines.length) conclusionSummary = summaryLines.join("\n");
            }

            const entry: AuditSeatVerdict = canReadPrivateDetails
              ? {
                  reviewStepId: rStep.id,
                  reviewStepTitle: rStep.title,
                  reviewerSessionId: ra.assignee.sessionId,
                  ...(rSession?.alias ? { reviewerAlias: rSession.alias } : {}),
                  reviewAttemptId: ra.id,
                  status,
                  scopeCoverage,
                  reviewedRefs: [...scopedRefSet],
                  attestedCandidateDigest: attDigest,
                  stale: !isFreshCurrent,
                  ...(!isFreshCurrent && currentDigest ? { supersededByCandidateDigest: currentDigest } : {}),
                  ...(del?.state ? { deliveryState: del.state } : {}),
                  ...(ra.submittedAt ? { submittedAt: ra.submittedAt } : {}),
                  ...(scopedOverruled
                    ? {
                        overrideChanges: true,
                        ...(ra.review?.reason ? { overrideReason: ra.review.reason } : {}),
                      }
                    : {}),
                  ...(workBlockedByOtherCandidate ? { workBlockedByOtherCandidate: true } : {}),
                  ...(scopedAtts.length ? { attestations: scopedAtts } : {}),
                  changeRequests: scopedCRs.map((cr) => ({
                    ref: cr.ref,
                    reason: cr.reason,
                    ...(cr.quote ? { quote: cr.quote } : {}),
                  })),
                  ...(ra.reviewGap ? { reviewGap: ra.reviewGap } : {}),
                  ...(conclusionSummary ? { conclusionSummary } : {}),
                  ...(reviewOutputs.length ? { reviewOutputs } : {}),
                }
              : {
                  reviewStepId: rStep.id,
                  reviewStepTitle: rStep.title,
                  reviewerSessionId: ra.assignee.sessionId,
                  ...(rSession?.alias ? { reviewerAlias: rSession.alias } : {}),
                  reviewAttemptId: ra.id,
                  status,
                  scopeCoverage,
                  reviewedRefs: [...scopedRefSet],
                  attestedCandidateDigest: attDigest,
                  stale: !isFreshCurrent,
                  ...(!isFreshCurrent && currentDigest ? { supersededByCandidateDigest: currentDigest } : {}),
                  ...(scopedOverruled ? { overrideChanges: true } : {}),
                  ...(workBlockedByOtherCandidate ? { workBlockedByOtherCandidate: true } : {}),
                  ...(scopedAtts.length
                    ? {
                        attestations: scopedAtts.map(({ ref, contentHash, verdict }) => ({
                          ref,
                          ...(foldedRefSet.has(ref) ? {} : { contentHash }),
                          verdict,
                        })),
                      }
                    : {}),
                  detailsRedacted: true,
                  changeRequests: [],
                };

            if (isFreshCurrent) {
              currentVerdicts.push(entry);
              matchedCurrent = true;
              if (status === "confirmed") {
                for (const liveItem of matchedLiveItems) coveredConfirmedLiveRefs.add(liveItem.ref);
              }
            } else if (ra.items || ra.reviewGap || scopedCRs.length > 0 || scopedAtts.length > 0) {
              historicalVerdicts.push(entry);
            }
          }

          if (!matchedCurrent) {
            const rStepStatus = stepStatusById.get(rStep.id);
            const activeDeliveryState = activeAttempt ? this.access.delivery(activeAttempt)?.state : undefined;
            currentVerdicts.push({
              reviewStepId: rStep.id,
              reviewStepTitle: rStep.title,
              reviewerSessionId: rStep.assignee.sessionId,
              ...(rSession?.alias ? { reviewerAlias: rSession.alias } : {}),
              ...(activeAttempt ? { reviewAttemptId: activeAttempt.id, deliveryState: activeDeliveryState } : {}),
              status: derivePendingSeatStatus(rStepStatus, activeAttempt, activeDeliveryState, Boolean(currentDigest)),
              scopeCoverage: "none",
              reviewedRefs: [],
              attestedCandidateDigest: null,
              stale: false,
              changeRequests: [],
            });
          }
        }

        const uncoveredRefs = currentItems.filter((i) => !coveredConfirmedLiveRefs.has(i.ref)).map((i) => i.ref);
        const coverage = {
          totalItems: currentItems.length,
          coveredItems: coveredConfirmedLiveRefs.size,
          uncoveredRefs,
        };

        // Compute consensus strictly from caller-visible verdicts (`blindRedacted` seats remain `"pending"`).
        // When the producer has not delivered any output yet (`!currentDigest`), align 1:1 with authoritative DAG step status
        // (`cancelled` / `failed` / `not_submitted`) instead of falsely reporting `"pending"` (awaiting review).
        const producerStepStatus = stepStatusById.get(pStep.id);
        let consensus: AuditCandidateConsensus;
        if (!currentDigest) {
          if (producerStepStatus === "cancelled" || w.control === "cancelled") {
            consensus = "cancelled";
          } else if (producerStepStatus === "failed" || producerStepStatus === "rejected") {
            consensus = "failed";
          } else {
            consensus = "not_submitted";
          }
        } else if (seatBindings.length === 0) {
          consensus = accepted ? "accepted_without_review" : "unreviewed";
        } else if (currentVerdicts.some((v) => !v.blindRedacted && v.status === "changes_requested" && !v.overrideChanges)) {
          consensus = "changes_requested";
        } else if (currentVerdicts.some((v) => !v.blindRedacted && v.status === "gap")) {
          consensus = "gap";
        } else if (
          currentVerdicts.some(
            (v) =>
              v.blindRedacted ||
              v.status === "pending" ||
              v.status === "in_review" ||
              v.status === "waiting_upstream" ||
              v.status === "not_started" ||
              v.status === "unmentioned",
          )
        ) {
          consensus = "pending";
        } else if (currentVerdicts.some((v) => v.status === "changes_requested" && v.overrideChanges)) {
          consensus = "overruled_changes";
        } else if (currentVerdicts.every((v) => v.status === "confirmed" && !v.stale)) {
          consensus = uncoveredRefs.length === 0 ? "passed" : "partial_confirmed";
        } else {
          consensus = "pending";
        }

        const ordinaryConsumers: AuditOrdinaryConsumer[] = (ordinaryConsumersByProducer.get(pStep.id) ?? []).map(
          ({ step: cStep, role }) => {
            const cSession = this.host.bus.sessions.get(cStep.assignee.sessionId);
            return {
              stepId: cStep.id,
              stepTitle: cStep.title,
              assigneeSessionId: cStep.assignee.sessionId,
              ...(cSession?.alias ? { assigneeAlias: cSession.alias } : {}),
              status: stepStatusById.get(cStep.id) ?? "pending",
              role,
            };
          },
        );

        return {
          producerStepId: pStep.id,
          producerStepTitle: pStep.title,
          producerSessionId: pStep.assignee.sessionId,
          ...(pAttempt ? { producerAttemptId: pAttempt.id } : {}),
          ...(producerStepStatus ? { producerStepStatus } : {}),
          candidateDigest: currentDigest,
          items,
          coverage,
          consensus,
          currentVerdicts,
          historicalVerdicts,
          ordinaryConsumers,
        };
      });

      // Authoritative Releases & TraceGraph summary via single-source `WorkReleases.forWorkVisibleTo(workId, actor)`:
      // owner (`"user"`) sees all active/withdrawn releases; non-owner actors (including delegated work owners)
      // ONLY see active releases where they are an explicit live reader passing `allows()`.
      const rawReleases = this.releases?.forWorkVisibleTo(w.workId, actor) ?? [];
      const visibleReleases: AuditReleaseSummary[] = [...rawReleases]
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.releaseId.localeCompare(b.releaseId))
        .map((r) => ({
          releaseId: r.releaseId,
          targetRoomId: r.roomId,
          ref: r.ref,
          workRevision: r.workRevision,
          status: r.withdrawnAt ? ("withdrawn" as const) : ("active" as const),
          createdAt: r.createdAt,
          ...(r.withdrawnAt ? { withdrawnAt: r.withdrawnAt } : {}),
        }));

      const traceIdSet = new Set<string>();
      const pushMsgTrace = (msgId: string | undefined) => {
        if (!msgId) return;
        const msg = this.host.sourceMessage(msgId);
        if (msg?.traceId) traceIdSet.add(msg.traceId);
      };
      pushMsgTrace(w.roomRequest?.messageId);
      for (const a of w.attempts) {
        if (!isPrivileged && !this.access.canReadAttempt(actor, w, a)) continue;
        pushMsgTrace(this.access.delivery(a)?.messageId);
        for (const inp of a.inputs) pushMsgTrace(inp.attachment?.messageId);
      }
      const workStatus: AuditTraceSummary["workStatus"] =
        w.control === "cancelled"
          ? "missing"
          : accepted
            ? "accepted"
            : audience.state === "delivered" || audience.state === "awaiting_acceptance"
              ? "delivered"
              : audience.state === "working" || audience.state === "awaiting_review"
                ? "dispatched"
                : audience.state === "missing" || audience.state === "failed"
                  ? "missing"
                  : "recommended";
      const traceSummary: AuditTraceSummary = {
        roomId: w.roomId,
        workId: w.workId,
        revision: w.revision,
        traceIds: [...traceIdSet].sort(),
        workStatus,
        activeReleaseCount: visibleReleases.filter((r) => r.status === "active").length,
        withdrawnReleaseCount: visibleReleases.filter((r) => r.status === "withdrawn").length,
      };

      const base: Omit<AuditProjection, "markdown" | "markdownBytes" | "markdownLines" | "markdownTruncated"> = {
        derivedOnly: true,
        writable: false,
        workId: w.workId,
        roomId: w.roomId,
        revision: w.revision,
        control: w.control,
        state: audience.state,
        policyEpoch: this.host.store.provenance.epoch,
        observedAt: new Date().toISOString(),
        accepted,
        ...(audience.acceptanceStatus === "active" && audience.activeAcceptanceId
          ? { acceptanceId: audience.activeAcceptanceId, acceptanceStatus: "active" as const }
          : audience.acceptanceStatus === "suspended"
            ? { acceptanceStatus: "suspended" as const }
            : {}),
        ...(audience.userDecision !== undefined ? { userDecision: audience.userDecision } : {}),
        nextActor: audience.nextActor,
        candidates,
        ...(visibleReleases.length ? { releases: visibleReleases } : {}),
        traceSummary,
      };

      const wantMarkdown = input.format === "markdown" || input.format === "both";
      if (!wantMarkdown) return base;
      const mdByteCap = actor === "user" ? MAX_AUDIT_MARKDOWN_BYTES : AGENT_AUDIT_MARKDOWN_BYTES;
      const markdown = renderAuditProjectionMarkdown(base, MAX_AUDIT_MARKDOWN_LINES, mdByteCap, w.objective);
      const markdownBytes = Buffer.byteLength(markdown, "utf8");
      const markdownLines = markdown ? markdown.split("\n").length : 0;
      const markdownTruncated = markdown.includes("... [truncated:");
      return { ...base, markdown, markdownBytes, markdownLines, markdownTruncated };
    });
  }

  register() {
    this.host.tool(
      "keelbay_audit_projection",
      "Read-only audit state projection derived strictly from Work/Attempt/attestations/changeRequests/reviewGap/acceptance with candidateDigest fencing, blind/cross-seat privacy isolation, exact per-producer attribution, and <=220-line Markdown snapshot export. Zero writable board state.",
      auditProjectionSchema,
      true,
      (actor, input) => this.project(actor, input),
    );
  }
}
