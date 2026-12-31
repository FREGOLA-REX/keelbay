import { mergeWindow, windowRequest, type SnapshotUpdate, type SnapshotFocus } from "./history-window.js";
import type {
  AcceptanceState,
  Artifact,
  AsideAskInput,
  AsideCitation,
  AsideResponse,
  AsideSuggestedAction,
  AuditProjectionResponse,
  AuditSeatVerdictView,
  BusEvent,
  BudgetUsage,
  RoomBudgets,
  ContextSnapshot,
  Conversation,
  Delivery,
  DeliveryReceipt,
  ExpectedRecipient,
  DiscoveredEndpoint as AdapterEndpoint,
  HandoffBriefResponse,
  Membership,
  Message,
  NativeEvent,
  NativeTurnPage,
  NativeSyncCheckpoint,
  WorkProgress,
  Participant,
  PolicyDocument,
  RoomAccessResponse,
  RoomAutoPresetRequest,
  RoomAutoSummary,
  RoomDeliveries,
  RoomPolicy,
  Session,
  SessionRuntime,
  WorktreeDiffFile,
  WorktreeDiffReport,
  WorktreeView,
} from "@keelbay/core";

export type {
  AsideAskInput,
  AsideCitation,
  AsideResponse,
  AsideSuggestedAction,
  AuditProjectionResponse,
  AuditSeatVerdictView,
  HandoffBriefResponse,
  WorktreeDiffFile,
  WorktreeDiffReport,
  WorktreeView,
};

export type ConversationView = Conversation & {
  policy?: RoomPolicy;
  budgetUsage?: BudgetUsage;
  submitted?: number;
  state?: {
    paused: boolean;
    rounds: number;
    policyRevision: string;
    activeTraceId?: string;
    traceRounds?: Record<string, number>;
  };
  document: PolicyDocument | null;
};

export type NeedsYouKind = "decide" | "answer" | "reply" | "failed" | "new";
export type NeedsYouItem = {
  kind: NeedsYouKind;
  id: string;
  at: number;
  title: string;
  conversation?: string;
  project?: string;
  projects?: readonly string[];
  ref?: string;
};
export type NeedsYouResult = {
  counts: Record<NeedsYouKind, number>;
  total: number;
  byProject: Record<string, number>;
  items: NeedsYouItem[];
};

export type Snapshot = {
  inspection?: HistorySlice & { id: string };
  roomQuestions?: import("@keelbay/core").RoomQuestions;
  roomDeliveries?: RoomDeliveries;
  roomAuto?: RoomAutoSummary;
  roomActiveWorks?: Record<string, number>;
  sessionAgents?: Record<string, { agentId: string; name: string; revision: number }>;
  roomAudiences: Record<string, import("@keelbay/core").RoomAudience>;
  roomExternalReaders?: Record<string, boolean>;
  workProgress?: WorkProgress;
  workTitles?: Record<string, string>;
  resultStamps?: (string | null)[];
  decisions: Record<string, AcceptanceState>;
  policyEpoch?: number;
  deliveryRevision?: number;
  cursor: { instance: string; revision: number; event: number };
  modules?: string[];
  resumeOptions?: string[];
  usageOptions?: string[];
  workspaceId: string;
  conversations: ConversationView[];
  globalDocument: PolicyDocument | null;
  sessions: (Session & { studioDemo: boolean })[];
  participants: Participant[];
  memberships: Membership[];
  runtimes: Record<string, SessionRuntime>;
  /** Per conversation: where the loaded window starts and whether older messages exist before it. */
  history: Record<string, { hasMore: boolean; fromSeq?: number; throughSeq?: number; expanded?: boolean }>;
  artifacts: Artifact[];
  artifactCursor?: { revision: number; count: number };
  nativeCheckpoints: Record<string, NativeSyncCheckpoint>;
  events: BusEvent[];
  lastEventSeq: number;
} & HistorySlice;

/** Messages with their deliveries, receipts and context metadata (the compiled text is fetched on demand). */
export type HistorySlice = {
  messages: (Message & { sourceClipped?: true })[];
  deliveries: (Delivery & { canQueueInIde?: boolean })[];
  receipts: DeliveryReceipt[];
  contexts: Record<string, ContextMeta>;
};

export type ContextMeta = Omit<ContextSnapshot, "query">;

export type DiscoveredEndpoint = AdapterEndpoint & { registered: boolean };

// Same-origin in Vite dev (proxy); override for a remote daemon.
export const API_BASE: string = import.meta.env?.VITE_KEELBAY_API ?? "";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly revoked = false,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export class OfflineWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OfflineWriteError";
  }
}

let authRevokedHandler: ((explicitRevoke: boolean) => void) | undefined;
export function onAuthRevoked(cb: (explicitRevoke: boolean) => void) {
  authRevokedHandler = cb;
}

let offlineWriteGuard: { isConnected: () => boolean; notice: () => string } | undefined;
export function setOfflineWriteGuard(isConnected: () => boolean, notice: () => string) {
  offlineWriteGuard = { isConnected, notice };
}

const READONLY_TOOL_NAMES = new Set([
  "work_overview",
  "work_get",
  "work_evidence",
  "work_open",
  "work_results",
  "work_releases",
  "work_preview",
  "work_publish_preview",
  "context_overview",
  "context_preview",
  "learning_overview",
  "access_history",
  "agent_overview",
  "agent_preview",
  "search",
  "read",
  "team_preview",
  "team_outcome",
  "memory_findings",
  "individual_examples",
  "individual_preview",
  "individual_report",
  "team_examples",
  "team_report",
]);

function isOfflineWriteBlocked(method: string, path: string): boolean {
  if (!offlineWriteGuard || offlineWriteGuard.isConnected()) return false;
  if (method === "GET" || method === "HEAD") return false;
  const pathname = path.split("?", 1)[0]!;
  if (
    pathname === "/api/owner/connect" ||
    pathname === "/api/owner/disconnect" ||
    pathname === "/api/owner/status" ||
    pathname === "/api/snapshot"
  ) {
    return false;
  }
  if (pathname.startsWith("/api/tools/keelbay_")) {
    const toolName = pathname.slice("/api/tools/keelbay_".length);
    if (READONLY_TOOL_NAMES.has(toolName)) return false;
  }
  return true;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const method = (init?.method ?? "GET").toUpperCase();
  if (isOfflineWriteBlocked(method, path)) {
    throw new OfflineWriteError(offlineWriteGuard!.notice());
  }
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  if (text) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = {};
    }
  }
  if (!response.ok) {
    const errCode = typeof json.error === "string" ? json.error : `${response.status} ${path}`;
    const revoked = Boolean(json.revoked);
    if (
      (response.status === 401 || errCode === "owner_required") &&
      path !== "/api/owner/connect" &&
      path !== "/api/owner/status"
    ) {
      authRevokedHandler?.(revoked);
    }
    throw new ApiError(errCode, response.status, revoked);
  }
  return json as T;
}

const post = <T>(path: string, body: unknown = {}, signal?: AbortSignal) =>
  request<T>(path, { method: "POST", body: JSON.stringify(body), signal });

export type NativeRecord = {
  events: NativeEvent[];
  checkpoint: NativeSyncCheckpoint | null;
  bindingEpoch: number;
  hasEarlier: boolean;
};

export const api = {
  confirmReader:(code:string,target:{sessionId:string;epoch:number}|{name:string})=>post("/api/owner/confirm-reader",{...target,code}),
  ownerStatus: (signal?: AbortSignal) =>
    request<{ connected: boolean; revoked?: boolean }>("/api/owner/status", signal ? { signal } : undefined),
  readerAccess: () => request<{ sessionId: string; connections: number; pending: number }[]>("/api/owner/readers"),
  disconnectReader:(sessionId:string)=>post("/api/owner/disconnect-reader",{sessionId}),
  connect: (code: string) => post<{ok: true}>("/api/owner/connect",{code}),
  disconnectOwner: () => post<{ ok: true }>("/api/owner/disconnect"),
  needsYou: () => request<NeedsYouResult>("/api/needs-you"),
  roomAccess: (roomId: string) => request<RoomAccessResponse>(`/api/rooms/${encodeURIComponent(roomId)}/access`),
  workAccess: (
    body:
      | RoomAutoPresetRequest
      | {
          mode?: "member";
          roomId: string;
          sessionId: string;
          delegate: boolean;
          auto: boolean;
          accept: boolean;
          revokeHistorical?: true;
          expectedRevision: string;
          idempotencyKey?: string;
          codex?: { enabled: boolean; revision: string };
        },
  ) => post<RoomAccessResponse | Record<string, unknown>>("/api/access/work", body),
  grant: (kind: "context", body: object) => post(`/api/access/${kind}`, body),
  tool: <T>(name: string, body: object, signal?: AbortSignal) => post<T>(`/api/tools/keelbay_${name}`, body, signal),
  async snapshot(previous?: Snapshot | null, earlier?: string, focus?: SnapshotFocus): Promise<Snapshot> {
    if (previous?.cursor) {
      const update = await post<SnapshotUpdate>("/api/snapshot", windowRequest(previous, earlier, focus));
      const merged = mergeWindow(previous, update);
      if (merged) return merged;
    }
    const fresh = await request<Snapshot>("/api/snapshot");
    if (focus?.inspectMessage && previous?.cursor.instance === fresh.cursor.instance &&
        !fresh.messages.some(m => m.id === focus.inspectMessage)) {
      const retry = await post<SnapshotUpdate>("/api/snapshot", windowRequest(fresh, undefined, focus));
      return mergeWindow(fresh, retry) ?? fresh;
    }
    return fresh;
  },
  discover: () => request<{ endpoints: DiscoveredEndpoint[] }>("/api/discover"),

  registerSession: (input: {
    provider: string;
    host: string;
    harness: string;
    nativeIdentity: string;
    displayName: string;
    adapterId?: string;
    workdir?: string;
  }) => post<Session>("/api/sessions", input),
  nativeUsage: (id: string, epoch: number, revision: number) =>
    post<import("@keelbay/core").NativeUsage>(`/api/sessions/${encodeURIComponent(id)}/usage`, { epoch, revision }),
  nativeAccess: (id: string, epoch: number, revision: number, enabled: boolean) =>
    post(`/api/sessions/${encodeURIComponent(id)}/native-access`, { epoch, revision, enabled }),
  confirmBinding: (id: string) => post<{ deliveries: Delivery[] }>(`/api/sessions/${id}/confirm-binding`),
  interrupt: (id: string) => post<{ interrupted: boolean }>(`/api/sessions/${id}/interrupt`),
  native: (id: string, limit = 200) =>
    request<NativeRecord>(`/api/sessions/${id}/native?limit=${limit}`),
  nativeTurn: (id: string, saved: boolean, after?: string) => {
    const query = new URLSearchParams();
    if (saved) query.set("saved", "1");
    if (after) query.set("after", after);
    return request<NativeTurnPage>(`/api/deliveries/${encodeURIComponent(id)}/native${query.size ? "?" + query : ""}`);
  },
  context: (deliveryId: string) => request<ContextSnapshot>(`/api/deliveries/${deliveryId}/context`),
  retryUncertain: (id: string, submissionId: string, recipient: string, reason: string) =>
    post<Delivery>(`/api/deliveries/${encodeURIComponent(id)}/retry-uncertain`, {
      submissionId, recipient, reason, acceptDuplicateRisk:true, expiresAt:Date.now()+45_000,
    }),
  queueInIde: (deliveryId: string, revision: number, submissionId?: string) =>
    post<Delivery>(`/api/deliveries/${encodeURIComponent(deliveryId)}/queue`, { revision, submissionId: submissionId ?? null }),
  cancelDelivery: (deliveryId: string) => post<Delivery>(`/api/deliveries/${deliveryId}/cancel`),
  updateSession: (id: string, input: { displayName?: string; archived?: boolean }) =>
    post<Session & { nativeRenameError?: string }>(`/api/sessions/${id}`, input),
  setCommunication: (id: string, enabled: boolean) =>
    post<{ deliveries: Delivery[] }>(`/api/sessions/${id}/communication`, { enabled }),
  markReady: (id: string) => post<{ deliveries: Delivery[] }>(`/api/sessions/${id}/ready`),
  directConversation: (id: string) => post<Conversation>(`/api/sessions/${id}/direct`),

  /** Load the optional studio cast used by “Watch a demo” (not present on a normal serve). */
  ensureStudioDemo: () => post<{ ok: boolean; roomId: string }>("/api/studio-demo/ensure"),
  createRoom: (title: string) => post<Conversation>("/api/rooms", { title }),
  renameRoom: (roomId: string, title: string) => post<Conversation>(`/api/rooms/${roomId}`, { title }),
  setWakeMode: (roomId: string, mode: string, coordinatorParticipantId?: string) =>
    post<RoomPolicy>(`/api/rooms/${roomId}/wake-mode`, { mode, coordinatorParticipantId }),
  setPaused: (roomId: string, paused: boolean) =>
    post<{ paused: boolean; deliveries: Delivery[] }>(`/api/rooms/${roomId}/pause`, { paused }),
  publishRoomPolicy: (
    roomId: string,
    input: { markdown: string; expectedRevision: number } & Partial<RoomBudgets>,
  ) => post<{ document: PolicyDocument; policy: RoomPolicy }>(`/api/rooms/${roomId}/policy`, input),
  publishGlobalPolicy: (markdown: string, expectedRevision: number) => post<PolicyDocument>("/api/policy/global", { markdown, expectedRevision }),
  joinRoom: (roomId: string, participantId: string, historyScope?: Membership["historyScope"]) =>
    post<Membership>(`/api/rooms/${roomId}/members`, { participantId, historyScope }),
  leaveRoom: (roomId: string, participantId: string) =>
    post<Membership>(`/api/rooms/${roomId}/members/${participantId}/leave`),

  send: (
    conversationId: string,
    input: {
      text: string;
      senderId?: string;
      source?: "user" | "agent";
      target?: { kind: "room" | "participant"; id: string };
      mentionParticipantIds?: string[];
      expectedRecipients?: ExpectedRecipient[];
      expectedAudience?: string;
      artifactIds?: string[];
      traceId?: string;
      causalParentIds?: string[];
      isManualWake?: boolean;
      idempotencyKey?: string;
    },
  ) => post<{ message: Message; deliveries: Delivery[] }>(`/api/conversations/${conversationId}/send`, input),
  preview: (conversationId: string, input: { text: string; recipientSessionId?: string; artifactIds?: string[] }) =>
    post<{ recipientSessionId?: string; snapshot: ContextSnapshot }>(
      `/api/conversations/${conversationId}/preview`,
      input,
    ),
  revise: (messageId: string, text: string) => post<Message>(`/api/messages/${messageId}/revise`, { text }),
  uploadArtifact: (input: { name: string; mime: string; contentBase64: string; conversationId?: string; uploadKey?: string; createdBy?: string }) =>
    post<Artifact>("/api/artifacts", input),
  artifactUrl: (id: string) => `${API_BASE}/api/artifacts/${encodeURIComponent(id)}/content`,
  artifactContent: async (id: string) => {
    const response = await fetch(api.artifactUrl(id));
    if (!response.ok) throw new Error(((await response.json().catch(() => ({}))) as { error?: string }).error ?? `${response.status}`);
    return response;
  },

  // ── Workbench APIs (strictly same-origin daemon endpoints) ──
  worktrees: (filter?: { workId?: string; sessionId?: string; status?: "active" | "dirty" | "removing" | "archived" }) => {
    const query = new URLSearchParams();
    if (filter?.workId) query.set("workId", filter.workId);
    if (filter?.sessionId) query.set("sessionId", filter.sessionId);
    if (filter?.status) query.set("status", filter.status);
    return request<{ worktrees: WorktreeView[] }>(`/api/worktrees${query.size ? "?" + query : ""}`);
  },
  worktreeDiff: (id: string) => request<WorktreeDiffReport>(`/api/worktrees/${encodeURIComponent(id)}/diff`),
  removeWorktree: (id: string, confirmOwner: boolean) =>
    request<WorktreeView>(`/api/worktrees/${encodeURIComponent(id)}?confirmOwner=${confirmOwner ? "true" : "false"}`, {
      method: "DELETE",
      body: JSON.stringify({ confirmOwner }),
    }),
  asideAsk: (input: AsideAskInput, signal?: AbortSignal) => post<AsideResponse>("/api/aside/ask", input, signal),
  handoffBrief: (input: { projectId?: string; roomId?: string; workId?: string }) => {
    const query = new URLSearchParams();
    if (input.projectId) query.set("projectId", input.projectId);
    if (input.roomId) query.set("roomId", input.roomId);
    if (input.workId) query.set("workId", input.workId);
    return request<HandoffBriefResponse>(`/api/handoff-brief${query.size ? "?" + query : ""}`);
  },
  auditProjection: (workId: string, format: "json" | "markdown" | "both" = "both") =>
    request<AuditProjectionResponse>(`/api/works/${encodeURIComponent(workId)}/audit-projection?format=${format}`),
  auditMarkdownUrl: (workId: string, download = false) =>
    `${API_BASE}/api/works/${encodeURIComponent(workId)}/audit-markdown${download ? "?download=1" : ""}`,
  setRoomTrustTopology: (roomId: string, trustTopology: "shared_boundary" | "personal_team") =>
    post<{ roomId: string; trustTopology: "shared_boundary" | "personal_team"; policyEpoch: number; changed: boolean }>(
      `/api/rooms/${encodeURIComponent(roomId)}/trust-topology`,
      { trustTopology },
    ),
  getProjectTrustPolicy: (projectId: string) =>
    request<{ projectId: string; trustPolicy: ProjectTrustPolicyDto | null; active: boolean }>(
      `/api/projects/${encodeURIComponent(projectId)}/trust-policy`,
    ),
  setProjectTrustPolicy: (
    projectId: string,
    input: {
      expectedRevision?: number;
      allowedSources: string[];
      excludedSources?: string[];
      targetSessions: string[];
      expiresAt: string;
      objective?: string;
    },
  ) => post<ProjectTrustPolicyDto>(`/api/projects/${encodeURIComponent(projectId)}/trust-policy`, input),
  revokeProjectTrustPolicy: (projectId: string) =>
    request<ProjectTrustPolicyDto & { revokedGrants: number; active: boolean }>(
      `/api/projects/${encodeURIComponent(projectId)}/trust-policy`,
      { method: "DELETE" },
    ),
};

export type ProjectTrustPolicyDto = {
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

export type TurnProgressStage = "waiting_host" | "running_silent" | "streaming" | "tool_running";
export type TurnProgressTool = {
  id: string;
  name: string;
  status: "running" | "completed" | "failed";
  startedAt?: number;
  durationMs?: number;
};
export type TurnProgressPlanItem = { id: string; title: string; status?: string };
export type TurnProgressView = {
  sessionId: string;
  conversationId?: string;
  messageId?: string;
  turnRunId: string;
  attemptId: string;
  bindingEpoch: number;
  seq: number;
  stage: TurnProgressStage;
  deliveryConfirmed: boolean;
  startedAt: number;
  updatedAt: number;
  elapsedMs: number;
  text: string;
  textBytes: number;
  truncated: boolean;
  omittedBytes: number;
  tools: TurnProgressTool[];
  hostPlan?: { items: TurnProgressPlanItem[]; ephemeral: true };
  detail?: string;
};
export type TurnProgressDeltaFrame = {
  sessionId: string;
  conversationId?: string;
  messageId?: string;
  turnRunId: string;
  attemptId: string;
  bindingEpoch: number;
  baseSeq: number;
  seq: number;
  stage: TurnProgressStage;
  deliveryConfirmed: boolean;
  startedAt: number;
  updatedAt: number;
  elapsedMs: number;
  textDelta?: string;
  textReset?: boolean;
  text?: string;
  textBytes: number;
  truncated: boolean;
  omittedBytes: number;
  tools?: TurnProgressTool[];
  hostPlan?: { items: TurnProgressPlanItem[]; ephemeral: true };
  detail?: string;
};
export type TurnProgressDoneFrame = {
  sessionId: string;
  conversationId?: string;
  turnRunId: string;
  attemptId: string;
  bindingEpoch: number;
  membershipEpoch?: number;
  scope?: "turn" | "session";
  minBindingEpoch?: number;
  seq: number;
  reason: "completed" | "failed" | "interrupted" | "revoked" | "uncertain_delivery";
  at: number;
};
export type TurnProgressSnapshotFrame = {
  turns: TurnProgressView[];
  droppedFrames: number;
};
export type TurnProgressHandlers = {
  snapshot: (frame: TurnProgressSnapshotFrame) => void;
  delta: (frame: TurnProgressDeltaFrame) => void;
  done: (frame: TurnProgressDoneFrame) => void;
};

export const HEARTBEAT_TIMEOUT_MS = 7_500;

export type EventStreamCloseReason = "error" | "heartbeat_timeout";

export type EventStreamResyncFrame = {
  reason: "catchup_limit_exceeded" | "event_history_pruned";
  requestedSince: number;
  earliestAvailableSeq: number | null;
  latestSeq: number;
};

export type OpenEventStreamOptions = {
  heartbeatTimeoutMs?: number;
  EventSourceCtor?: typeof EventSource;
  onResync?: (frame: EventStreamResyncFrame) => void;
};

export function openEventStream(
  since: number,
  onEvent: (event: BusEvent) => void,
  onState: (open: boolean, reason?: EventStreamCloseReason) => void,
  onProgress?: TurnProgressHandlers,
  options?: OpenEventStreamOptions,
) {
  const Ctor = options?.EventSourceCtor ?? EventSource;
  const timeoutMs = options?.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;
  const source = new Ctor(`${API_BASE}/api/events/stream?since=${since}`);
  let closed = false;
  let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;

  const clearWatchdog = () => {
    if (heartbeatTimer !== undefined) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  const armWatchdog = () => {
    if (closed || timeoutMs <= 0) return;
    clearWatchdog();
    heartbeatTimer = setTimeout(() => {
      if (closed) return;
      closed = true;
      clearWatchdog();
      source.close();
      onState(false, "heartbeat_timeout");
    }, timeoutMs);
  };

  source.addEventListener("heartbeat", () => {
    if (closed) return;
    armWatchdog();
  });
  source.addEventListener("bus", (raw) => {
    if (closed) return;
    armWatchdog();
    try {
      onEvent(JSON.parse((raw as MessageEvent).data) as BusEvent);
    } catch {
      // Ignore malformed bus event JSON rather than throwing inside the EventSource listener (`W9-DEFECT-03`).
    }
  });
  source.addEventListener("resync", (raw) => {
    if (closed) return;
    armWatchdog();
    try {
      const frame = JSON.parse((raw as MessageEvent).data) as EventStreamResyncFrame;
      options?.onResync?.(frame);
    } catch {
      options?.onResync?.({
        reason: "catchup_limit_exceeded",
        requestedSince: since,
        earliestAvailableSeq: null,
        latestSeq: since,
      });
    }
  });
  source.onmessage = () => {
    if (closed) return;
    armWatchdog();
  };
  if (onProgress) {
    source.addEventListener("turn_progress_snapshot", (raw) => {
      if (closed) return;
      armWatchdog();
      try {
        onProgress.snapshot(JSON.parse((raw as MessageEvent).data) as TurnProgressSnapshotFrame);
      } catch {
        // Ignore malformed progress snapshot JSON (`W9-DEFECT-03`).
      }
    });
    source.addEventListener("turn_progress", (raw) => {
      if (closed) return;
      armWatchdog();
      try {
        onProgress.delta(JSON.parse((raw as MessageEvent).data) as TurnProgressDeltaFrame);
      } catch {
        // Ignore malformed progress delta JSON (`W9-DEFECT-03`).
      }
    });
    source.addEventListener("turn_progress_done", (raw) => {
      if (closed) return;
      armWatchdog();
      try {
        onProgress.done(JSON.parse((raw as MessageEvent).data) as TurnProgressDoneFrame);
      } catch {
        // Ignore malformed progress done JSON (`W9-DEFECT-03`).
      }
    });
  }
  source.onopen = () => {
    if (closed) return;
    armWatchdog();
    onState(true);
  };
  source.onerror = () => {
    if (closed) return;
    // Re-arm the watchdog on transient EventSource errors so a silently stalled CONNECTING
    // retry loop cannot hang forever without tripping heartbeat_timeout (`W9-DEFECT-03`).
    armWatchdog();
    onState(false, "error");
  };
  armWatchdog();
  return () => {
    closed = true;
    clearWatchdog();
    source.close();
  };
}
