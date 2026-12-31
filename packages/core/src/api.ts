import type { TraceLimit } from "./budgets.js";
import type {
  AcceptanceState,
  Conversation,
  Delivery,
  DeliveryReceipt,
  Membership,
  Message,
  RoomPolicy,
  Session,
} from "./types.js";

/** Narrow Bus API shared by UI RPC and MCP facades. */
export type KeelbayBusApi = {
  listSessions(): Promise<Session[]>;
  listRooms(): Promise<Conversation[]>;
  getMemberships(conversationId: string): Promise<Membership[]>;
  getRoomPolicy(conversationId: string): Promise<RoomPolicy>;

  joinRoom(input: { conversationId: string; participantId: string; historyScope?: Membership["historyScope"] }): Promise<Membership>;
  leaveRoom(input: { conversationId: string; participantId: string }): Promise<Membership>;

  setWakeMode(input: {
    conversationId: string;
    mode: RoomPolicy["wakeMode"];
    coordinatorParticipantId?: string;
  }): Promise<RoomPolicy>;

  send(input: {
    conversationId: string;
    senderId: string;
    target: Message["target"];
    text: string;
    mentionParticipantIds?: string[];
    idempotencyKey: string;
    traceId?: string;
    causalParentIds?: string[];
    source?: Message["source"];
    isManualWake?: boolean;
  }): Promise<{ message: Message; deliveries: Delivery[] }>;

  listMessages(conversationId: string): Promise<Message[]>;
  listInbox(sessionId: string): Promise<Delivery[]>;
  getReceipts(deliveryId: string): Promise<DeliveryReceipt[]>;
};

/** Machine-readable stop reasons. Never infer these from chat or stderr. */
export type NativeStop = "approval_required" | "authentication_required" | "max_tokens" | "max_turn_requests" |
  "refusal" | "cancelled";
export type MissingResult = NativeStop | "no_result" | "failed" | "connection_lost";

/** Current local CLI observation. Never a statement about an earlier turn. */
export type NativeUsage = {
  pool: "Codex" | "Gemini";
  checkedAt: number;
  windows: { minutes: number; remainingPercent: number; resetsAt: number }[];
};

/** Controls whether bounded local work completes on delivery or requires human acceptance. */
export type CompletionPolicy = "delivery" | "owner_acceptance" | "legacy";

export type RoomAutoCandidate = {
  sessionId: string;
  alias: string;
  displayName: string;
  epoch: number;
  membershipEpoch: number;
  eligible: boolean;
  ineligibleReasons: string[];
  isSuggested?: boolean;
};

export type RoomAutoView = {
  mode: "off" | "preset" | "custom";
  enabled: boolean;
  delegateSessionId?: string;
  delegateEpoch?: number;
  delegateMembershipEpoch?: number;
  suggestedDelegate?: RoomAutoCandidate;
  customDelegates: string[];
  unavailableReason?: string;
  candidates: RoomAutoCandidate[];
  affectedActiveWorkCount: number;
  impact?: RoomAutoImpact;
};

export type RoomAutoPresetRequest = {
  mode: "auto_preset";
  roomId: string;
  enabled: boolean;
  delegateSessionId?: string;
  delegateEpoch?: number;
  delegateMembershipEpoch?: number;
  confirmCustom?: boolean;
  expectedRevision: string;
  idempotencyKey: string;
};

export type RoomAutoImpact = {
  affectedActiveWorkCount: number;
  unsentAutoAttemptCount: number;
  inFlightSentAttemptCount: number;
  deliveredWorkCount: number;
  completedWorkCount: number;
  awaitingAcceptanceCount: number;
};

export type RoomAccessResponse = {
  revision: string;
  auto: RoomAutoView;
  grants: {
    sessionId: string;
    roomId: string;
    epoch: number;
    membershipEpoch: number;
    delegate: boolean;
    auto: boolean;
    accept: boolean;
    generation: string;
    roleRevision?: string;
    epochs?: { delegate?: string; auto?: string; accept?: string; support?: string };
    codex?: { enabled: boolean; revision: string };
  }[];
  codex: { sessionId: string; revision: string; enabled: boolean }[];
  shares: unknown[];
  historicalPresetWorks?: Record<string, number>;
  preservedGrants?: { sessionId: string; kept: string[] }[];
  impact?: RoomAutoImpact;
  replayed?: boolean;
};

export type CoordinatorAvailability = {
  sessionId: string;
  available: boolean;
  reason?: "disabled" | "left_room" | "grant_revoked" | "offline" | "attached" | "failed";
};

export type DeliveryVerificationSummary = {
  state: "not_required" | "pending" | "passed" | "failed" | "invalidated";
  passedChecks: number;
  totalChecks: number;
  independentReviewPassed: boolean;
};

export type BlockedStepSummary = {
  stepId: string;
  title: string;
  assignee: string;
  status: string;
  code: string;
  hostActionRequired?: boolean;
  availableActions: string[];
};

export type WorkDeliveryStatus = "delivered" | "completed" | "paused" | "superseded" | "invalidated" | "cancelled";

export type WorkDeliveryNotification = {
  key: string;
  recipient: "user";
  workId: string;
  roomId: string;
  revision: number;
  deliveryId: string;
  eventType: "work_delivered";
  status: WorkDeliveryStatus;
  createdAt: string;
  readAt?: string;
  objective: string;
  summary: string;
  verification?: DeliveryVerificationSummary;
  items?: { stepId: string; attemptId: string; ref: string; name: string; kind?: string }[];
};

export type RoomDeliveries = Record<
  string,
  {
    count: number;
    unreadCount: number;
    workId?: string;
    deliveryId?: string;
    headline?: string;
    verified?: boolean;
  }
>;

export type RoomAutoSummary = Record<
  string,
  {
    revision: string;
    enabled: boolean;
    mode: "off" | "preset" | "custom";
    delegateSessionId?: string;
  }
>;

/** Owner-only progress projection. Never includes result bodies or proof of reading. */
export type WorkProgress = {
  workId: string;
  revision: number;
  state: string;
  owner: string;
  completionPolicy?: CompletionPolicy;
  deliveryId?: string;
  lastDeliveryId?: string;
  lastDeliveryRevision?: number;
  lastDeliveryStatus?: WorkDeliveryStatus;
  unreadDelivery?: boolean;
  nextActor?: "user" | "coordinator" | "worker" | "none";
  coordinatorStatus?: CoordinatorAvailability;
  verification?: DeliveryVerificationSummary;
  blockedSteps?: BlockedStepSummary[];
  stamp: string;
  steps: { sessionId: string; epoch: number; status: string; limit?: TraceLimit }[];
};

/** A single question can be opened directly. Multiple questions open the room's list. */
export type RoomQuestions = Record<string, { count: number; workId?: string }>;

/** Private to the human owner and the coordinator of this exact selection. */
export type WorkQuestion = {
  id: string;
  revision: number;
  actor: string;
  actorEpoch: number;
  at: string;
  question: string;
  reason: string;
  options?: { label: string; consequence: string; recommended?: boolean }[];
  answer?: { text: string; at: string };
  /** Internal boundary pinning fields (`a11y-check-PREVIEW-EPOCH`) preserving revision>=2 answerability. */
  attemptKey?: string;
  trustTopology?: "shared_boundary" | "personal_team";
  roomAccessRevision?: string;
  roomPolicyRevision?: string;
};

/** Current formal opinions on one disputed output. The original text stays
 * in the corresponding review attempt. An omission is not an endorsement. */
export type ReviewComparison = {
  ref: string;
  reviews: {
    reviewStepId: string;
    reviewedRef?: string;
    finding: "requested" | "clear" | "gap" | "unmentioned" | "overruled";
  }[];
};

/** The paired owner's summary has no inputs, evidence, or action capabilities. */
export type WorkSummary = {
  workId: string;
  revision: number;
  roomId: string;
  owner: string;
  ownerCurrent: boolean;
  title?: string;
  objective: string;
  state: string;
  completionPolicy?: CompletionPolicy;
  steps: { id: string; status: string; limit?: TraceLimit }[];
  updatedAt?: string;
  lastAcceptance?: AcceptanceState;
  lastAcceptanceRevision?: number;
  deliveryId?: string;
  lastDeliveryId?: string;
  lastDeliveryRevision?: number;
  lastDeliveryStatus?: WorkDeliveryStatus;
  unreadDelivery?: boolean;
  nextActor?: "user" | "coordinator" | "worker" | "none";
  coordinatorStatus?: CoordinatorAvailability;
  verification?: DeliveryVerificationSummary;
  blockedSteps?: BlockedStepSummary[];
  userDecision?: "answer" | "release" | "review" | "accept" | "takeover" | "submission" | "signIn" | "missing" | "verify" | "access" | "start" | "limits";
};
export type WorkGroup = "decisions" | "delivered" | "coordinator" | "ongoing" | "paused" | "blocked" | "affected" | "previous";
export type WorkAnchors = Partial<Record<WorkGroup, string>>;
export type WorkPage = {
  entries: WorkSummary[];
  total: number;
  offset: number;
  previous?: string;
  next?: string;
  last?: string;
};
export type WorkOverview = Partial<Record<WorkGroup, WorkPage>>;

/** Current room history access for a new owner post. A zero membership epoch
 * denotes an explicit future-history grant independent of room membership. */
export type RoomAudience = {
  revision: string;
  readers: { id:string; name:string; alias:string; bindingEpoch:number; membershipEpoch:number }[];
};
