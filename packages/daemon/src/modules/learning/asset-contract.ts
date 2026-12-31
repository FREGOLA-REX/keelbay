import {
  SCOPE_KINDS,
  type ActiveAssetKind,
  type AssetMode,
  type AssetStatus,
} from "@keelbay/core";
import { z } from "zod";
import type { Context } from "../context.js";
import { id, text } from "../host.js";
import type { ExperimentEnvironmentSnapshot, VersionAuthorizationPosture } from "./experiment-env.js";

export const requires = z.strictObject({
  roles: z
    .array(z.enum(["coordinator", "worker", "reviewer"]))
    .min(1)
    .max(3),
  tools: z.array(id).max(12),
  evidence: z.array(id).max(12),
});
export type MethodRequires = z.output<typeof requires>;

export const recallScope = z.strictObject({
  roomId: id.optional(),
  projectId: id.optional(),
  workId: id
    .optional()
    .describe("For use in work, pass workId and attemptId together. The daemon derives the audience."),
  attemptId: id.optional(),
});
export const recallQuery = recallScope.extend({
  ranked: z.boolean().optional().describe("Rank permitted full text using BM25. All exact identifiers must match."),
  query: z.string().trim().max(300),
  version: id.optional(),
  limit: z.int().min(1).max(12).optional(),
  cursor: id.optional(),
});
export const memoryQuery = recallQuery.extend({
  planning: z
    .literal(true)
    .optional()
    .describe("Only for a delegated coordinator in this room, with its approved tools."),
  browse: z
    .literal(true)
    .optional()
    .describe(
      "Only to deliberately read a page of all accessible memories with an empty query. This supplies full content and can restrict future sharing.",
    ),
  substring: z
    .boolean()
    .optional()
    .describe(
      "Only for a deliberate fragment search, e.g. part of an order code. May return other identifiers. Omit when verifying a specific one.",
    ),
});
export const scopeSchema = z.strictObject({
  kind: z.enum(SCOPE_KINDS),
  id: id.optional(),
});
export const proposal = z.strictObject({
  topic: text.max(100),
  grants: z.array(id).min(1).max(32),
  scope: scopeSchema,
  assetId: id.optional(),
  expectedRevision: z.int().positive().optional(),
  parents: z.array(id).max(8).optional(),
  expiresAt: z.iso.datetime({ offset: true }).optional(),
});
export const versionPin = z.strictObject({
  assetId: id,
  version: id,
  hash: id,
  expectedRevision: z.int().positive(),
});
export type VersionPin = z.infer<typeof versionPin>;
export const decideAsset = versionPin.extend({
  companion: versionPin.optional(),
  together: z.array(versionPin.extend({companion:versionPin.optional()})).min(1).max(7).optional(),
  action: z.enum(["adopt", "reject", "withdraw", "rollback", "dispute", "undo"]),
  reason: text.optional(),
  cascadePromoted: z.boolean().optional(),
}).refine((v) => v.action === "undo" || Boolean(v.reason), { path: ["reason"], message: "reason_required" });
export type Proposal = z.output<typeof proposal>;
export type Scope = z.output<typeof scopeSchema>;
export type Source = ReturnType<Context["learningSource"]>;
export type MemoryClaim = {
  text: string;
  grants: string[];
  support: string[];
};
export type AssetVersion = {
  id: string;
  assetId: string;
  kind: ActiveAssetKind;
  mode: AssetMode;
  hash: string;
  topic: string;
  content: string;
  /** The local curator quoted both ends of one longer original. */
  partialQuote?: true;
  grants: string[];
  requires?: MethodRequires;
  // When true each independent origin reproduces the entire approved text.
  // All other versions require the complete conjunction of their origins.
  independentSupport?: true;
  /** Per-claim live endorsement mapping for merged/rescoped memories (sources vs support separation). */
  claims?: MemoryClaim[];
  /** Immutable historical origin lineage preserved across merges, rescopes and splits. */
  lineageSources?: string[];
  /** Source version IDs retired into this merged or rescoped memory successor (for anti-revival ledger decomposition). */
  mergedFrom?: string[];
  /** Source version from which a surviving split candidate was derived after partial revocation. */
  splitFrom?: string;
  /** Controlled owner-confirmed promotion from a project-scoped memory into workspace scope. */
  promotedFrom?: { version: string; projectId: string };
  /** Admission gate outcome for auto-captured memory: "auto" (low-risk direct activation) vs "owner_approved" (explicit confirmation). */
  admission?: "auto" | "owner_approved";
  /** Explicit deterministic reason a memory candidate was gated to pending owner confirmation. */
  confirmationReason?: string;
  trainingLabels?: Record<string, { expected: "pass" | "flag"; protected: boolean; critical?: boolean }>;
  scope: Scope;
  readers: { id: string; epoch: number; membership?: number }[];
  createdAt: string;
  expiresAt?: string;
  redacted?: boolean;
  parents: string[];
  support: string[];
  baseline?: string;
  study?: string;
  reversal?: { version: string; ruleId: string };
  /** Only the team version owns the immutable pairing. Reverse lookup is derived. */
  reviewCheck?: string;
  /** Source of a routing condition, never a grant on the other room. */
  transferFrom?: string;
  localMatches?: number;
  teamProject?: { id: string; revision: number };
};
export type Decision = {
  at: string;
  version: string;
  action: Exclude<z.infer<typeof decideAsset>["action"], "undo"> | "retire";
  batch?: string;
  atomic?: true;
  reason: string;
};
export type Asset = {
  id: string;
  revision: number;
  mode: AssetMode;
  versions: AssetVersion[];
  decisions: Decision[];
  outputReview?: import("./practice-outputs.js").OutputReview;
};
export type Status = AssetStatus;
export type AdmissionSnapshot = {
  versionId: string;
  ticketId: string;
  /** All replay tickets (primary + continuation batches) verified for this version at adoption. */
  ticketIds?: string[];
  setId: string;
  /** Additional disjoint continuation ReplaySet IDs bound to this version at adoption. */
  continuationSetIds?: string[];
  protectionSetIds?: string[];
  qualified: true;
  evidenceType: "deterministic" | "blind_judge" | "mixed" | "unverified";
  calibrationManifest: string;
  calibrationScope: "single_host" | "cross_family";
  /** Semantic experiment environment fingerprint captured at adoption (`PG1-D`). */
  envFingerprint?: string;
  /** Structured semantic experiment environment snapshot captured at adoption (`PG1-D`). */
  envSnapshot?: ExperimentEnvironmentSnapshot;
  /** Version-scoped beneficiary authorization posture digest captured at adoption (`PG1-D`). */
  authPostureFingerprint?: string;
  /** Structured beneficiary authorization posture captured at adoption (`PG1-D`). */
  authPosture?: VersionAuthorizationPosture;
  effectiveNoiseAtAdopt: number;
  realAaCountAtAdopt: number;
  realAaBarActiveAtAdopt: boolean;
  agreementNeededAtAdopt: number | null;
  costPassed: true;
  adoptedAt: string;
};
export type Qualification = (value: AssetVersion, evidenceOnly?: boolean) => boolean;
