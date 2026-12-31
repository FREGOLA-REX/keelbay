import { WORK_SOURCE_LIMIT, type MissingResult } from "@keelbay/core";
import { z } from "zod";
import type { Binding, GrantEpochs, Supply } from "./host.js";
import { id, key, room, text, requireThat } from "./host.js";

const symbol = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/)
  .describe(
    "Internal key, e.g. result. Use an ASCII letter first, then ASCII letters, digits, - or _ only (48 characters max).",
  );
const sha = z.string().regex(/^[0-9a-f]{64}$/);
export const check = z.strictObject({
  kind: z.enum(["readable", "report", "build_passed", "node_syntax", "sha256", "json"]),
  version: id.optional().describe("Consumer contract revision"),
  expectedHash: sha.optional(),
  testedVersion: id.optional(),
  environment: id.optional(),
  checker: id.optional(),
});
const report = z.strictObject({
  outcome: z.enum(["passed", "failed", "unknown", "error"]),
  testedVersion: id,
  environment: id,
  checker: id,
  checkerVersion: id,
  log: text,
});
const patch = z.strictObject({
  repository: id,
  base: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/),
  target: z
    .string()
    .regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/)
    .optional(),
  files: z.array(z.string().min(1).max(512)).min(1).max(128).describe(
    "All Git paths in patch order, decoded names without a/ or b/. For rename/copy use the destination, for deletion use the old name.",
  ),
});
const attestationVerdict = z.enum(["confirmed", "needs_changes", "gap"]);
export const attestedRef = z.strictObject({
  ref: id,
  contentHash: sha,
  verdict: attestationVerdict,
});
export const attestation = attestedRef.extend({
  note: text.max(1024).optional(),
});
export type AttestedRef = z.infer<typeof attestedRef>;
export type Attestation = z.infer<typeof attestation>;

export const output = z.strictObject({
  name: symbol,
  text,
  kind: z.enum(["text", "file", "artifact", "patch", "report"]).optional().describe(
    "Omit for ordinary text, including written review reports. Use report only with a structured report object containing a check outcome, version, environment, checker and log.",
  ),
  artifactId: id.optional(),
  patch: patch.optional(),
  report: report.optional(),
  attestedRef: attestedRef.optional().describe(
    "Optional version-pinned reference confirming or flagging an exact bound upstream output without copying its full text.",
  ),
});
export const mutation = z.strictObject({ workId: id, idempotencyKey: key });
export const change = mutation.extend({ expectedRevision: z.int().positive() });
// Keep the same binding instructions where a coordinator chooses a version
// and where it passes the chosen version to Work or Plan.
export const sharedInputGuide =
  "Copy each selected keelbay_work_releases row's binding object unchanged, including the release: prefix. Use a supported version only for an explicit historical request (requireCurrent:false). Never put release IDs in the objective or invent IDs.";

const released = z.strictObject({
  releaseId: id.describe("Exact binding.releaseId from keelbay_work_releases in this room. Keep its entire prefix and ID."),
  requireCurrent: z
    .boolean()
    .optional()
    .describe("Defaults to true. Use false only to check a supported historical version."),
  check: check.optional(),
});
export type ReleasedSource = z.infer<typeof released>;
const messageSource = z.strictObject({
  messageId: id,
  revision: z.int().positive(),
  artifactId: id.optional().describe(
    "Bind only this exact attachment from the same room post. Copy its artifactId and the message revision (not the file version). Omit for text only. Use separate entries for text and each file.",
  ),
});
export type MessageSource = z.infer<typeof messageSource>;
// A new MCP assignment must declare its scope. Direct protocol clients
// omitting it still go through Work's existing approval policy.
export const agentEffect = z.enum(["local", "external", "unknown"]).describe(
  "Declare local only for bounded work without external effects, such as comparing supplied data. External or unknown effects wait for human approval.",
);
export const completionPolicy = z.enum(["delivery", "owner_acceptance", "legacy"]).describe(
  "Completion policy: delivery completes bounded local work upon verified delivery; owner_acceptance requires explicit human owner sign-off; legacy preserves prior room acceptance rules.",
);
export type CompletionPolicy = z.infer<typeof completionPolicy>;
export function effectiveCompletionPolicy(r: Pick<Revision, "completionPolicy">): CompletionPolicy {
  return r.completionPolicy ?? "legacy";
}
export const projectPin = z.strictObject({ id, revision: z.int().positive() }).nullable().optional()
  .describe("Owner-selected project and exact revision. Omit to preserve the previous binding. Null clears it.");
export const spec = z.strictObject({
  id: symbol,
  title: text,
  effect: agentEffect.optional(),
  assignee: id.describe("Copy an exact @alias, including the leading @, from keelbay_room."),
  produces: z.array(z.union([symbol, z.strictObject({ name: symbol, kind: z.enum(["file", "patch"]) })]))
    .min(1).max(12)
    .describe(
      'Use a name for a flexible result. For each required original use {name, kind: "file"} or {name, kind: "patch"} for a Git patch. Choose a member with uploads. A caption will not satisfy either.',
    ),
  approveResult: z
    .literal(true)
    .optional()
    .describe("Human owner only. Agent callers must omit this field even with automatic work permission."),
  environment: id.optional().describe("Version of the effective execution environment or shared contract"),
  checks: z
    .array(z.strictObject({ item: symbol, check }))
    .max(12)
    .optional()
    .describe("Independent conditions for final acceptance"),
  criteria: z.array(text).max(8).optional(),
  requireReview: z.boolean().optional(),
  blindDraftId: id.optional().describe("Owner-sealed isolated first answer. Required only for blind."),
  reviewMode: z.enum(["self", "independent", "blind"]).optional().describe(
    "For review of bound inputs. Independent requires disjoint identities. Blind also requires a sealed isolated draft.",
  ),
  requiredResources: z.array(id).min(1).max(6).optional().describe(
    "Exact approved memory versions whose originals must be read in full on this assignment.",
  ),
  requireInputReview: z.literal(true).optional().describe(
    "Plan review step only. Require a decision on bound outputs. Report missing evidence separately from confirmed defects.",
  ),
  sources: z
    .array(z.union([messageSource, released]))
    .max(WORK_SOURCE_LIMIT)
    .optional(),
});
export const start = room.extend({
  project: projectPin,
  requiredResources: spec.shape.requiredResources,
  objective: text,
  title: text.optional(),
  effect: spec.shape.effect,
  completionPolicy: completionPolicy.optional(),
  assignee: spec.shape.assignee,
  requiredItems: spec.shape.produces,
  criteria: spec.shape.criteria,
  approveResult: spec.shape.approveResult,
  environment: spec.shape.environment,
  checks: spec.shape.checks,
  inputs: spec.shape.sources,
  idempotencyKey: key,
});
export const quoteLimit = 512;
export const MAX_CHANGE_REQUESTS = 48;
export const submit = mutation.extend({
  attemptId: id,
  items: z.array(output).min(1).max(12).describe(
    "One entry per required output, each with name and text. For team selection, text must be the exact answer ref or none.",
  ),
  candidateReviews: z.array(z.strictObject({
    ref: id, eligible: z.boolean(), reason: text.max(1024),
  })).min(2).max(4).optional().describe(
    "Only when a team assignment requires candidateReviews. Assess each answer ref against the task on its own merits, even if all must be declined.",
  ),
  reviewGap: text.max(1024).optional().describe(
    "Required input review only. If essential evidence is missing and no defect is confirmed, explain what is missing and how to verify it. Omit changeRequests. This holds the review.",
  ),
  changeRequests: z
    .array(z.strictObject({
      ref: id, reason: text,
      quote: z.string().min(1).max(quoteLimit).optional().describe(
        "For a quoted target copy a short, exact passage from this ref only. Preserve whitespace and punctuation.",
      ),
    }))
    .max(MAX_CHANGE_REQUESTS)
    .optional()
    .describe(
      "List each bound output requiring correction by ref and reason. If requireInputReview is set, send [] only after verifying no correction is needed. Do not flag diagnostic evidence or a valid negative conclusion.",
    ),
  attestations: z
    .array(attestation)
    .min(1)
    .max(MAX_CHANGE_REQUESTS)
    .optional()
    .describe(
      "Optional version-pinned attestations referencing exact bound upstream outputs and SHA-256 content hashes (confirmed | needs_changes | gap) without rewriting full upstream originals.",
    ),
  blindDigest: sha.optional().describe("For a blind comparison return the exact sealed first answer digest from work_get."),
  usedResources: z
    .array(id)
    .max(12)
    .optional()
    .describe("For guidance actually used, copy only exact version values from step.resources or work-scoped Memory, Skill or Playbook tools. Never add prefixes or use hashes. For partialQuote read every page using this assignment's ref first. Omit if none. Input refs, including release IDs, belong only in consumed."),
  consumed: z
    .array(z.string().min(1).max(640))
    .max(64)
    .optional()
    .describe("After reading all inputs, copy submission.arguments.consumed exactly. It covers the whole set, including inline and shared originals. Do not assemble a list from file reads."),
});
export type StepSpec = z.infer<typeof spec>;
export type Request = { idempotencyKey: string; workId?: string; expectedRevision?: number };
export type Step = Omit<StepSpec, "assignee"> & {
  assignee: Binding;
  /** Frozen disclosure limits for instructions, independent of supplies. */
  instructionOrigins?: string[];
  revision: number;
  current?: string;
  retained?: string;
  recheck?: string;
};
export type Check = z.infer<typeof check>;
export type Output = z.infer<typeof output>;
export type Verdict = "passed" | "failed" | "unknown" | "error";
export type CheckResult = {
  needsAttestation?: true;
  outcome: Verdict;
  reason: string;
  checker: string;
  version: string;
  environment: string;
};
export type Evidence = {
  ref: string;
  name: string;
  text: string;
  kind?: Output["kind"];
  report?: Output["report"];
  patch?: Output["patch"];
  attestedRef?: AttestedRef;
  artifactId?: string;
  attachment?: { messageId: string; revision: number };
  file?: { version: number; byteSize: number; mime: string; name: string };
  contentHash?: string;
  effectiveContextHash?: string;
  manifest?: {
    algorithm: string;
    inputs: string[];
    environment?: string;
    contract: string;
    producer?: { stepId: string; stepRevision: number; workRevision: number };
  };
  resources?: string[];
  syntax?: CheckResult;
};
export type Requirement = { stepId: string; item: string; check?: Check; review?: "target" | "quoted" };
export type Verification = CheckResult & {
  id: string;
  at: string;
  consumer: string;
  ref: string;
  contract: string;
  rule: Check;
  contentHash: string;
};
export type Reuse = {
  at: string;
  attemptId: string;
  revision: number;
  stepRevision: number;
  previous: string[];
  current: string[];
  state: "valid" | "needs_recheck" | "stale";
  reason: string;
};
export type ReviewLink = { reviewAttemptId: string; ref: string };
export type Attempt = {
  agentPin?: string;
  id: string;
  stepId: string;
  stepRevision: number;
  revision: number;
  assignee: Binding;
  createdAt: string;
  automatic: boolean;
  /** A one-shot human approval is consumed by this exact assignment. */
  approveResult?: true;
  inputs: Evidence[];
  contractVersion?: string;
  consumption?: { blindDigest?: string; actor: string; at: string; refs: string[]; resources?: string[] };
  items?: Evidence[];
  /** Returned by the bound actor while transport evidence was not yet conclusive. */
  pendingResult?: { items: Evidence[]; at: string; deliveryId: string; submissionId?: string };
  submittedAt?: string;
  reviewGap?: string;
  changeRequests?: z.output<typeof submit>["changeRequests"];
  attestations?: Attestation[];
  candidateReviews?: z.output<typeof submit>["candidateReviews"];
  /** The Keelbay invocation ended. Losing the connection says nothing about external effects. */
  turnEnded?: { at: string; outcome: MissingResult };
  notifyOwner?: boolean;
  redo?: {
    retryOf: string;
    reason: string;
    // Only source coordinates persist. The review remains the sole writer of its text.
    attached?: ReviewLink[];
  };
  clearance?: { actor: "user"; digest: string; reason: string; at: string };
  review?: { actor: string; actorEpoch?: number; overrideChanges?: true; verdict: "approve" | "reject"; reason: string; at: string };
};
type Receipt = { key: string; digest: string; revision: number; attemptId?: string; acceptanceId?: string };
export type AcceptanceDecision = { actor: string; actorEpoch?: number; at: string; attemptIds: string[]; note: string };
export type Revision = {
  project?: NonNullable<z.output<typeof projectPin>>;
  revision: number;
  title?: string;
  objective: string;
  steps: Step[];
  rule?: { module: string; version: number; data: unknown };
  completionPolicy?: CompletionPolicy;
  grantEpochs?: GrantEpochs;
};
export type Work = Revision & {
  workId: string;
  /** Verified initiating user post, never supplied by a tool caller. */
  roomRequest?: { messageId: string; revision: number };
  roomId: string;
  owner: string;
  ownerBinding?: Binding;
  generation?: string;
  history: Revision[];
  control: "active" | "paused" | "cancelled";
  attempts: Attempt[];
  verifications?: Verification[];
  reuse?: Reuse[];
  attestations?: { ref: string; hash: string; at: string; actor: string; note: string }[];
  questions?: import("@keelbay/core").WorkQuestion[];
  requests: Receipt[];
  log: { actor: string; at: string; action: string; revision: number; reason?: string }[];
};

export function stepOf(work: Work, stepId: string) {
  const step = work.steps.find((s) => s.id === stepId);
  requireThat(step, "unknown_step", 422);
  return step;
}
export function active(work: Work, step: Step) {
  return work.attempts.find((a) => a.id === step.current);
}

/** Single authoritative lookup of the plan Revision snapshot that owns `targetRev`.
 * Control-only mutations (`keelbay_work_control`) advance `w.revision` to fence stale commands
 * without pushing duplicate plan snapshots into `w.history`; thus any `targetRev <= w.revision`
 * resolves to the earliest stored revision with `rev.revision >= targetRev`, or `w` itself. */
export function revisionFor(work: Work, targetRev: number): Revision | undefined {
  if (targetRev > work.revision) return undefined;
  for (const h of work.history) {
    if (h.revision >= targetRev) return h;
  }
  return work;
}

/** Return all attempts belonging to a specific plan revision bucket (`work` or an entry in `work.history`). */
export function attemptsForRevision(work: Work, rev: Revision): Attempt[] {
  const idx = rev === work ? work.history.length : work.history.indexOf(rev);
  if (idx < 0) return [];
  const prevRev = idx > 0 ? work.history[idx - 1]!.revision : 0;
  return work.attempts.filter((a) => a.revision > prevRev && a.revision <= rev.revision);
}
export function delivered(work: Work, step: Step) {
  const a = active(work, step);
  return (
    !!a?.items &&
    !a.reviewGap &&
    a.review?.verdict !== "reject" &&
    (!a.changeRequests?.length || a.review?.overrideChanges === true) &&
    (!step.requireReview || a.review?.verdict === "approve")
  );
}

/** An extension may restrict admission but it never creates attempts or writes Work state. */
export interface Rules {
  /** Persist the minimum version that can enforce this particular work. */
  versions: readonly number[];
  resolve(work: Work, step: Step, valid: (step: Step) => boolean): Evidence[] | undefined;
  inputs(work: Work, step: Step): Requirement[];
  dependencies(work: Work, step: Step): string[];
  dependents(work: Work, changed: Set<string>): Set<string>;
  automatic(work: Work): boolean;
  /** Selectors publish a reference itself. Equal bytes cannot substitute another ref. */
  exactInputRefs?(step: Step): boolean;
  /** A selection or abstention can be final even when all candidates are bad. */
  changeRequests?: false | { gapVersion: number; feedbackVersion?: number };
  selectsOriginal?(work: Work, step: Step): boolean;
  candidateReview?(work: Work, step: Step): boolean;
  /** A worker can change without recompiling the rule or its roster. */
  reassignable?: boolean;
  available?(work: Work): boolean;
  /** References fixed by the rule, even before its first actual supply. */
  resourceRefs?(work: Work): readonly string[];
  guidance?(work: Work, attempt: Attempt): Supply[] | undefined;
  validateResult?(work: Work, attempt: Attempt, items: Evidence[]): void;
  /** Owner-only descriptions of the exact outputs considered in an accepted review. */
  choices?(work: Work): Record<string, "selected" | "not_selected" | "none_selected"> | undefined;
}
