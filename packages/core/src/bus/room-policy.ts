import { DEFAULT_BUDGETS, validateBudgets, type RoomBudgets } from "../budgets.js";
import { fnv1a } from "../context.js";
import { parsePolicyDocument, PolicyFrontmatterError, WAKE_MODES } from "../policy-frontmatter.js";
import type { Membership, PolicyDocument, RoomPolicy, WakeMode } from "../types.js";
import { assertCoordinatorInvariant } from "../wake.js";

export const DEFAULT_ROOM_DOCUMENT =
  "# Working together\n\nKeep your own identity and the work you have in hand.\nWhen you need someone, @ them and say what you expect back. Attach your artifacts when you finish.";

export function defaultPolicy(
  conversationId: string,
  input: { wakeMode: WakeMode; coordinatorParticipantId?: string },
): RoomPolicy {
  return { conversationId, ...input, ...DEFAULT_BUDGETS };
}

export type DocumentInput = Pick<PolicyDocument, "scope" | "id" | "markdown" | "updatedBy">;

export function prepareDocument(input: DocumentInput, existing: PolicyDocument | undefined, publishedAt: string) {
  const markdown = input.markdown.trim();
  if (!markdown) throw new Error("markdown required");
  const { policy } = parsePolicyDocument(markdown);
  const document: PolicyDocument = {
    ...input, markdown, publishedAt, hash: fnv1a(markdown),
    publishedRevision: (existing?.publishedRevision ?? 0) + 1,
  };
  return { document, policy };
}

export type PolicyEdit = {
  conversationId: string;
  actorId: string;
  budgets?: Partial<RoomBudgets>;
  mode?: WakeMode;
  coordinatorParticipantId?: string;
  markdown?: string;
};

/** Resolve the entire edit against one set of active members. Neither the quick
 * fields nor the document can release a waiting delivery during validation. */
export function prepareRoomPolicy(
  current: RoomPolicy,
  input: PolicyEdit,
  existing: PolicyDocument | undefined,
  publishedAt: string,
  members: Membership[],
  resolve: (ref: string) => string | undefined,
) {
  const prepared = input.markdown === undefined ? undefined : prepareDocument(
    { scope: "room", id: input.conversationId, markdown: input.markdown, updatedBy: input.actorId },
    existing, publishedAt,
  );
  const header = prepared?.policy;
  const policy = { ...current, ...validateBudgets(input.budgets ?? {}), ...validateBudgets(header ?? {}) };
  const mode = header?.wakeMode ?? (header?.coordinator ? "coordinator" : input.mode);
  if (mode !== undefined) {
    if (!WAKE_MODES.includes(mode)) throw new Error("invalid wake mode");
    policy.wakeMode = mode;
    if (mode === "coordinator") {
      const requested = header?.coordinator ? resolve(header.coordinator) : input.coordinatorParticipantId;
      if (header?.coordinator && !requested)
        throw new PolicyFrontmatterError([`wake.coordinator "${header.coordinator}" is not an active member`]);
      const active = members.filter(m => !m.leftAt);
      const prior = active.find(m => m.participantId === current.coordinatorParticipantId);
      policy.coordinatorParticipantId = requested ?? prior?.participantId ?? active[0]?.participantId;
    }
    const check = assertCoordinatorInvariant(policy, members);
    if (!check.ok) throw new PolicyFrontmatterError([check.error]);
  }
  return { policy, document: prepared?.document };
}
