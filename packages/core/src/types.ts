import type { RoomBudgets } from "./budgets.js";
/**
 * Keelbay v1.0 domain types — aligned with docs/DOMAIN.md.
 * No room job roles. Coordinator is routing only.
 */

export type Provider = "codex" | "claude" | string;
export type Harness = "cli" | "app" | "ide" | string;
export type HostKind = "terminal" | "vscode_cli" | "app" | string;

export type WakeMode = "coordinator" | "swarm" | "mentions" | "manual";

export type DeliveryState =
  | "queued"
  | "held"
  | "dispatching"
  | "submitted"
  | "failed"
  | "uncertain"
  | "cancelled";

export type SubmissionChannel = "headless_resume" | "ide_queue" | "file_inbox";
export type ProofLevel = "enqueued" | "written" | "submitted" | "native_confirmed" | "agent_ack";

export type HoldReason =
  | "busy"
  | "disabled"
  | "room_paused"
  | "budget"
  | "round_budget"
  | "wakeup_budget"
  | "seats"
  | "offline"
  | "readonly"
  | "left_room"
  | "permission_changed"
  | "identity_changed"
  | "attached"
  | "context_too_large"
  | string;

export type Session = {
  id: string;
  workspaceId: string;
  provider: Provider;
  harness: Harness;
  host: HostKind;
  nativeIdentity: string;
  displayName: string;
  alias: string;
  communicationEnabled: boolean;
  archivedAt?: string;
  /** Adapter that submits input to this session; absent means the file inbox. */
  adapterId?: string;
  /** Working directory the native session belongs to (where its turns run). */
  workdir?: string;
  /** Binding generation: bumped when the session is re-bound to another native identity or adapter. */
  bindingEpoch?: number;
  /** Explicit owner consent for an adapter that defaults to observation.
   * Scoped to this native binding. A new binding starts without consent. */
  nativeResume?: { revision: number; enabled: boolean };
  /** The native session's title as Keelbay last read or wrote it; a different reading means it was renamed there. */
  nativeTitle?: string;
};

export type AdapterCapabilityFlags = {
  /** A user message to a session mid-turn joins that turn (the CLI's own "steer"), instead of waiting. */
  steer?: boolean;
  channels?: readonly SubmissionChannel[];
  maxConcurrentPerWorkdir?: number;
  discover: boolean;
  read: boolean;
  write: boolean;
  idleSignal: boolean;
  tail: boolean;
  createSession: boolean;
  /** Emits real fine-grained Lane 2 turn_progress deltas during native execution. */
  streamProgress?: boolean;
  /** Can execute directly inside an isolated Git worktree directory. */
  attachWorktree?: boolean;
  /** Supports artifact/patch upload back into Keelbay during a turn. */
  uploadArtifacts?: boolean;
};

export type Participant = {
  id: string;
  workspaceId: string;
  kind: "user" | "agent";
  sessionId?: string;
  userId?: string;
};

/** Explicit room privacy topology (room privacy boundary): defaults fail-closed to `shared_boundary`. */
export type RoomTrustTopology = "shared_boundary" | "personal_team";

export type Conversation = {
  id: string;
  workspaceId: string;
  kind: "direct" | "room";
  title: string;
  createdBy: string;
  policyDocumentId?: string;
  /** Explicit owner-declared room trust topology; omitted or any other value fails closed to `shared_boundary`. */
  trustTopology?: RoomTrustTopology;
};

export type Membership = {
  conversationId: string;
  participantId: string;
  permissions: string[];
  sinceSeq?: number;
  historyScope: "full" | "since_join" | "none";
  joinedAt: string;
  /** Differentiate re-entry even when two joins share a millisecond. */
  membershipEpoch?: number;
  leftAt?: string;
};

/** Room wake + budget. Coordinator is routing, not a job title. */
export type RoomPolicy = RoomBudgets & {
  conversationId: string;
  wakeMode: WakeMode;
  coordinatorParticipantId?: string;
};

export type ContentPart =
  | { kind: "text" | "markdown"; text: string }
  | { kind: "json"; value: unknown; schema?: string }
  | { kind: "artifact_ref"; artifactId: string; version: number };

export type AcceptanceRef = { workId: string; id: string };
export type AcceptanceState = "active" | "superseded" | "invalidated" | "suspended" | "unavailable";

export type Message = {
  id: string;
  workspaceId: string;
  conversationId: string;
  threadId?: string;
  seq: number;
  senderId: string;
  senderBindingEpoch?: number;
  senderMembershipEpoch?: number;
  /** Possible source versions at publication. An empty list distinguishes
   * a clean turn from an older message without a recorded boundary. */
  derivedFrom?: string[];
  /** A coordinator answered an actual receipt after adoption. This names
   * a historical decision and makes no assertion about the reply text. */
  acceptanceRef?: AcceptanceRef;
  directBindingEpoch?: number;
  target: { kind: "participant" | "room"; id: string };
  mentions: string[];
  parts: ContentPart[];
  replyToMessageId?: string;
  causalParentIds: string[];
  traceId: string;
  source: "user" | "agent" | "gateway";
  manualWake?: true;
  /** Opaque module-owned dispatch. A missing owner must never release it. */
  dispatch?: { module: string; ref: string; approveResult?:boolean };
  /** Native observation only. It has no authority to request another wake. */
  nativeReplyId?: string;
  turnRunId?: string;
  /** Native approval was unavailable before this reply. This never grants or substitutes for an action. */
  approvalBlocked?: "plan" | "acceptance" | "submission" | "tool";
  idempotencyKey: string;
  acceptedPolicyRevision: string;
  revision: number;
  createdAt: string;
};

export type Delivery = {
  id: string;
  messageId: string;
  messageRevision: number;
  recipientSessionId: string;
  conversationId: string;
  bindingEpoch?: number;
  membershipEpoch?: number;
  state: DeliveryState;
  reason?: HoldReason;
  /** What the adapter said about a hold (e.g. which process has the session open). */
  detail?: string;
  attemptCount: number;
  nextAttemptAt?: string;
  dispatchPolicyRevision: string;
  compiledContextHash?: string;
  /** Projection of the most recent invocation. Identity is immutable in the submission ledger. */
  submissionId?: string;
  channel?: SubmissionChannel;
  /** An unresolved earlier submission remains a possible duplicate after owner consent. */
  overrideOf?: string;
};

/** The recipients seen by the sender before an asynchronous request. */
export type ExpectedRecipient = Required<Pick<Delivery, "recipientSessionId" | "bindingEpoch" | "membershipEpoch">>;

export type DeliveryReceipt = {
  deliveryId: string;
  proofLevel: ProofLevel;
  adapterId: string;
  bindingEpoch: number;
  nativeMessageId?: string;
  observedAt: string;
};

/**
 * A record read back from the native session's own transcript. Keelbay never rewrites it;
 * correlation says how sure we are which Keelbay message it belongs to.
 */
export type NativeEvent = {
  clipped?: true;
  id: string;
  bindingEpoch?: number;
  sessionId: string;
  adapterId: string;
  nativeEventId: string;
  sourceVersion?: string;
  /** Unreadable lines recorded before this exact input in its source version.
   * Older events and uninterrupted prefixes have no known preceding gaps. */
  sourceGapsAtInput?: number;
  /** Only populated when explicitly attributed by the host. */
  phase?: "commentary" | "final_answer";
  nativeTime: string;
  ingestedAt: string;
  kind: "input" | "output" | "turn_started" | "turn_completed" | "turn_failed";
  text: string;
  correlatedMessageId?: string;
  correlatedDeliveryId?: string;
  turnRunId?: string;
  correlation: "exact" | "inferred" | "unknown";
};

/** An exact recorded input and a bounded page of inferred observations. */
export type NativeTurnPage = {
  previousSource: boolean;
  input: NativeEvent;
  events: NativeEvent[];
  more: boolean;
};

/** How far the native transcript of a session has been read. */
export type NativeProgress = "more" | "complete" | "partial_line";
export type NativeSyncCheckpoint = {
  /** Exact input still awaiting a turn boundary. Null means explicitly closed.
   * Only checkpoints written before this field was introduced omit it. */
  pendingInputId?: string | null;
  sessionId: string;
  source: string;
  cursor: number;
  version?:string;
  anchor?:string;
  modifiedAt?:number;
  length?:number;
  /** Stable when a poll finds no change. Coverage refers to this transcript version only. */
  lastSuccessAt?: string;
  progress?: NativeProgress;
  recentOnly?: boolean;
  gaps?: number;
  clipped?: number;
  error?: string;
};

export type PolicyDocument = {
  id: string;
  scope: "global" | "workspace" | "room";
  markdown: string;
  publishedRevision: number;
  hash: string;
  updatedBy: string;
  publishedAt: string;
};

export type Artifact = {
  id: string;
  workspaceId: string;
  conversationId?: string;
  hash: string;
  mime: string;
  byteSize: number;
  originalName: string;
  sourceSessionId?: string;
  sourceBindingEpoch?: number;
  sourceMessageId?: string;
  version: number;
  storageKey: string;
  createdBy: string;
  createdAt: string;
};

export type BusEventType =
  | "ModuleChanged"
  | "SessionRegistered"
  | "SessionUpdated"
  | "SessionCommunicationChanged"
  | "SessionExecutionChanged"
  | "SessionBindingChanged"
  | "NativeEventObserved"
  | "NativeSyncChanged"
  | "RoomCreated"
  | "RoomRenamed"
  | "RoomPolicyChanged"
  | "RoomPaused"
  | "MembershipChanged"
  | "PolicyPublished"
  | "MessageAccepted"
  | "MessageRevised"
  | "WakeSuppressed"
  | "DeliveryQueued"
  | "DeliveryHeld"
  | "DeliveryDispatching"
  | "DeliverySubmitted"
  | "DeliveryAcknowledged"
  | "DeliveryUncertain"
  | "DeliveryFailed"
  | "DeliveryCancelled"
  | "ArtifactCreated";

export type BusEvent = {
  id: string;
  workspaceId: string;
  conversationId?: string;
  seq: number;
  eventType: BusEventType;
  entityId: string;
  actorId: string;
  traceId?: string;
  causalParentIds: string[];
  serverTime: string;
  payloadVersion: 1;
  payload: Record<string, string | number | boolean | null | undefined>;
};
