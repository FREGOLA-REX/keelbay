import { createHash } from "node:crypto";
import { z } from "zod";
import { type Binding, id, key, room, text } from "./host-contract.js";

export const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const shareSchema = room.extend({ source: id, recipient: id, enabled: z.boolean() });
export const projectSchema = z.strictObject({
  projectId: id.optional(),
  expectedRevision: z.int().positive().optional(),
  title: text.max(128),
  sources: z.array(id).max(128),
  archived: z.boolean().optional(),
});
export const selectionSchema = z.strictObject({
  source: id.optional(),
  recipient: id,
  projectId: id.optional(),
  objective: text,
  refs: z.array(id).min(1).max(128).optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  until: z.iso.datetime({ offset: true }).optional(),
  all: z.boolean().optional(),
  includeFuture: z.boolean().optional(),
  oneTime: z.boolean().optional(),
  expiresAt: z.iso.datetime({ offset: true }).optional(),
  allowLearning: z.boolean().optional(),
  backfill: z.literal(true).optional().describe("Explicitly authorize the previewed model to process this one user original."),
});
export const exchangeSchema = z.strictObject({
  action: z.enum(["claim", "finish"]),
  handoffId: id,
  idempotencyKey: key,
});

export const projectTrustPolicySchema = z.strictObject({
  projectId: id,
  expectedRevision: z.int().nonnegative().optional(),
  allowedSources: z.array(id).min(1).max(128),
  excludedSources: z.array(id).max(128).default([]),
  targetSessions: z.array(id).min(1).max(64),
  expiresAt: z.iso.datetime({ offset: true }),
  objective: text.max(512).optional(),
});

export type ProjectTrustPolicy = {
  id: string;
  projectId: string;
  allowedSources: string[];
  excludedSources: string[];
  targetSessions: string[];
  expiresAt: string;
  objective?: string;
  grantIds: string[];
  revokedAt?: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
};

export type Project = {
  id: string;
  title: string;
  revision: number;
  sources: string[];
  archived: boolean;
  linkedAt?: Record<string, number>;
  trustPolicy?: ProjectTrustPolicy;
};
export type Target = { sessionId: string; epoch: number };
export type Share = { id: string; roomId: string; source: Binding; recipient: Binding; enabled: boolean };
export type Selection = z.infer<typeof selectionSchema>;
export type GrantSource = { source: string; sourceBinding: string; keys?: string[] };
export type AccessGrant = {
  id: string;
  sources: GrantSource[];
  recipient: Target;
  projectId?: string;
  objective: string;
  createdAt: string;
  expiresAt?: string;
  oneTime: boolean;
  allowLearning: boolean;
  state: "offered" | "active" | "finished" | "revoked";
  claim?: string;
  /** null for a direct session claim, undefined for pre-connection records. */
  claimedBy?: string | null;
  request: string;
  selectionDigest?: string;
  preview: string;
  room?: Share;
};
export type Scope = {
  source: string;
  authority: string;
  keys?: string[];
  grantId?: string;
  roomId?: string;
  projectId?: string;
  allowLearning?: boolean;
};
export type Filter = { roomId?: string; source?: string; projectId?: string; handoffId?: string };
