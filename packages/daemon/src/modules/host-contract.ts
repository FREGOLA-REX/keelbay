import type { Session, NativeCursor, HistoryPage } from "@keelbay/core";
import type { RequiredOriginal } from "@keelbay/core/node";
import { z } from "zod";
import type { Host } from "./host.js";

export const id = z.string().trim().min(1).max(512);
export const text = z.string().trim().min(1).max(4096);
export const key = z.string().trim().min(1).max(140);
export const room = z.object({ roomId: id }).strict();
export class Rejected extends Error {
  constructor(
    readonly status: number,
    code: string,
    readonly commitBeforeThrow = false,
  ) {
    super(code);
  }
}
export function requireThat(value: unknown, code: string, status = 409): asserts value {
  if (!value) throw new Rejected(status, code);
}

export type FetchHistory = (session: Session, cursor?: NativeCursor) => Promise<HistoryPage>;
export type LineageCheck = (version: string, actor: string, roomId: string | undefined, sources: readonly string[]) => boolean;
export type AgentDirectory = {
  pin(actor: string): string | undefined;
  attribution(id: string): { agentId: string; revision: number; name?: string } | undefined;
};
export type SupplyScope = {
  // Undefined means a standalone lookup. Null pins an unbound execution.
  agentPin?: string | null;
  recipients?: ReadonlySet<string>;
  actor: string;
  roomId?: string;
  projectId?: string;
  requiredResources?: readonly string[];
  planning?: { roles: ReadonlySet<string>; tools: ReadonlySet<string> };
  query: string;
  workId?: string;
  attemptId?: string;
};
// Internal provenance & adaptive-budget metadata. Never serialized on the wire.
export const authority = Symbol("authority");
export const flaggedRefs = Symbol("flaggedRefs");
export const requiredOriginal = Symbol("requiredOriginal");
export const relevanceScore = Symbol("relevanceScore");
export const pinnedOverflow = Symbol("pinnedOverflow");
export const standingPinned = Symbol("standingPinned");
export const exactRecall = Symbol("exactRecall");
export const SUPPLY_LIMIT = 8;

/** 5-stage Skill/asset attribution contract shared by `AssetRecall`, `WorkEvidence`, and `learningTrace`. */
export function skillAttribution(stages: {
  recommended?: boolean;
  supplied?: boolean;
  readComplete?: boolean;
  declared?: boolean;
  followed?: boolean;
}) {
  return {
    recommended: Boolean(stages.recommended),
    supplied: Boolean(stages.supplied),
    readComplete: Boolean(stages.readComplete),
    declared: Boolean(stages.declared),
    followed: Boolean(stages.followed),
  };
}
export type Supply = {
  [authority]?: string;
  [requiredOriginal]?: RequiredOriginal;
  [flaggedRefs]?: string[];
  [relevanceScore]?: number;
  [pinnedOverflow]?: true;
  [standingPinned]?: true;
  [exactRecall]?: true;
  version: string;
  kind: string;
  topic: string;
  content: string;
  hash: string;
  module: string;
  appliesTo?: "session" | "project" | "room" | "workspace";
  adoption?: "owner_approved" | "auto";
  partialQuote?: true;
  requiredOriginal?: RequiredOriginal;
  sourceHit?: { hash: string; start: number; end: number; offset: number };
  // Other permitted same-topic versions. These IDs alone prove no supply.
  compareWith?: string[];
} &
  // A full reference list always identifies its reader. The compact
  // directory has a count but no readable references.
  (| { readWith: "keelbay_read" | "keelbay_work_open"; refs: string[]; sourceCount?: never }
    | { readWith?: undefined; refs: never[]; sourceCount: number }
  );
// Transport-authenticated origin. Never parsed from tool arguments.
export type TurnOrigin = {
  id: string;
  allowed?: readonly string[];
  agentPin?: string | null;
  messageId?: string;
  assignment?: string;
};
// A bounded tool list is not necessarily text-only. Full native workers
// keep attachment search and file inputs within their existing grants.
export const permitsFileAccess = (allowed?: readonly string[]) => !allowed || allowed.includes("keelbay_artifact_get");

export type Actor = string; // "user" or authenticated session ID
export type Plugin = {
  name: string;
  requires?: string[];
  /** Which committed changes to this module may alter a session's tool list? */
  affectsCatalog?(entity: string, actor: Actor): boolean;
  install(host: Host): void | (() => void);
};
export type Binding = { sessionId: string; epoch: number; membershipEpoch: number };
export type GrantEpochs = { delegate?: string; auto?: string; accept?: string; support?: string };
export type GrantProvenance = {
  presetAdded?: { delegate?: boolean; auto?: boolean };
  presetId?: string;
};
export type RoomAccessReceipt = {
  key: string;
  digest: string;
  result: Record<string, unknown>;
  at: string;
};
export type RoomAccessState = {
  roomId: string;
  revision: string;
  trustTopology?: "shared_boundary" | "personal_team";
  trustUpdatedAt?: string;
  trustDowngradeReason?: string;
  preset?: {
    enabled: boolean;
    presetId: string;
    delegate?: Binding;
  };
  requests: RoomAccessReceipt[];
};
export type Grant = Binding & {
  roomId: string;
  delegate: boolean;
  auto: boolean;
  accept: boolean;
  generation: string;
  epochs?: GrantEpochs;
  roleRevision?: string;
  provenance?: GrantProvenance;
  codex?: { enabled: boolean; revision: string };
};
/** Grants saved before per-capability epochs use only their original generation. */
export function grantEpochs(g: Grant | undefined): GrantEpochs {
  if (!g) return {};
  return g.epochs ?? {
    ...(g.delegate ? { delegate: g.generation } : {}),
    ...(g.auto ? { auto: g.generation } : {}),
    ...(g.accept ? { accept: g.generation } : {}),
  };
}
export const grantSchema = room.extend({
  mode: z.literal("member").optional(),
  sessionId: id,
  delegate: z.boolean(),
  auto: z.boolean(),
  accept: z.boolean(),
  revokeHistorical: z.literal(true).optional(),
  codex: z.strictObject({ enabled: z.boolean(), revision: id }).optional(),
  expectedRevision: z.string().min(1).optional().transform((value) => {
    requireThat(value, "refresh_room_access", 409);
    return value;
  }),
  idempotencyKey: z.string().min(1).max(200).optional(),
});
export const autoPresetSchema = room.extend({
  mode: z.literal("auto_preset"),
  enabled: z.boolean(),
  delegateSessionId: id.optional(),
  delegateEpoch: z.int().positive().optional(),
  delegateMembershipEpoch: z.int().positive().optional(),
  confirmCustom: z.boolean().optional(),
  expectedRevision: z.string().min(1),
  idempotencyKey: z.string().min(1).max(200),
});
export const workAccessSchema = z.union([autoPresetSchema, grantSchema]);
