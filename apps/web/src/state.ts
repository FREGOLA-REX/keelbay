import { hiddenMessages } from "./preferences.js";
import { labels } from "./locale.js";
import { DEFAULT_BUDGETS } from "@keelbay/core";
import type { Artifact, WakeMode, Message, DeliveryReceipt, NativeSyncCheckpoint } from "@keelbay/core";
import type { ContextMeta, NeedsYouResult, Snapshot, NativeRecord } from "./api.js";
export type ContextTab = "history" | "grants" | "projects" | "pair" | "learning" | "agents" | "plugins";

export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
export const motionPreference = window.matchMedia("(prefers-reduced-motion: reduce)");
/** Station spots per room size, so a small room stays balanced and the left side stays clear for the drop zone until it hides at six. */
const stationLayouts: Array<Array<[number, number]>> = [
  [[60, 46]],
  [[45, 46], [75, 46]],
  [[43, 27], [76, 27], [60, 72]],
  [[43, 27], [76, 27], [43, 72], [76, 72]],
  [[43, 27], [76, 27], [43, 72], [76, 72], [58, 53]],
  [[43, 27], [76, 27], [43, 72], [76, 72], [24, 53], [58, 53]],
];
export function stationPosition(index: number, count: number): [number, number] {
  const layout = stationLayouts[Math.min(Math.max(count, 1), stationLayouts.length) - 1]!;
  return layout[index % layout.length]!;
}
/** Where "you" sit in the flow graph, as percentages like the member positions. */
export const userGraphPosition: [number, number] = [22, 18];
export const graphPositions: Array<[number, number]> = [
  [64, 24],
  [76, 52],
  [48, 76],
  [22, 52],
  [76, 78],
  [22, 78],
];
export const palette = ["#e2794f", "#5c9bd6", "#e0ab45", "#9079d0", "#4caa86", "#e06f8f", "#47a9bb"];
export const stateLabels = labels<string>({
  running: "Working",
  idle: "Ready",
  dormant: "Asleep",
  waiting_human: "Needs you",
  disabled: "Muted",
  offline: "Offline",
  unknown: "Unknown",
});
export const reasonLabels = labels<string>({
  busy: "Busy right now; delivers when it finishes",
  disabled: "It has stopped receiving messages",
  room_paused: "Room delivery is paused",
  budget: "AI message limit reached",
  round_budget: "The discussion hit its round limit; waiting for you to continue it",
  wakeup_budget: "This thread has used all its wake-ups",
  seats: "All seats are in use. Delivery resumes when one frees up.",
  native_unavailable: "Check the native CLI and its sign-in before sending a new message.",
  readonly: "This session is read-only",
  offline: "The session is offline",
  left_room: "It left the room, so nothing more is delivered",
  attached: "Another app is using this conversation. Keelbay will check again automatically.",
  workdir_busy: "Another session is using this folder. Keelbay will try again automatically.",
  workdir_unavailable: "The work directory cannot be reserved safely.",
  queue_unavailable: "The native queue is unavailable. Check the connected app.",
  submission_changed: "The original delivery is frozen. Review the changes before sending a correction.",
  identity_changed: "The session's identity changed; delivers after you confirm",
  permission_changed: "Delivery on hold. Check the recipient’s access to the source material before sharing.",
  context_too_large: "Too long for its context limit: shorten it or raise the limit",
  cancelled_by_user: "Cancelled by you",
  coordinator_left: "Coordinator left the room",
  external_reader_joined: "External reader joined the room",
  module_unavailable: "Required module is unavailable",
  unsupported_adapter: "This session adapter does not support delivery",
});
/** Short form for chips and the delivery board. */
export const reasonShort = labels<string>({
  busy: "Busy",
  disabled: "Muted",
  room_paused: "Room paused",
  budget: "Rate limit",
  round_budget: "Round limit",
  wakeup_budget: "Wake-up limit",
  seats: "No free seat",
  native_unavailable: "Check native app",
  readonly: "Read-only",
  offline: "Offline",
  left_room: "Left room",
  workdir_busy: "Waiting for folder",
  workdir_unavailable: "Directory unavailable",
  queue_unavailable: "Queue unavailable",
  submission_changed: "Review changes",
  attached: "Waiting for the app",
  identity_changed: "Confirm identity",
  permission_changed: "Permissions",
  context_too_large: "Too long",
  cancelled_by_user: "Cancelled by you",
  coordinator_left: "Coordinator left",
  external_reader_joined: "External reader joined",
  module_unavailable: "Module unavailable",
  unsupported_adapter: "Unsupported adapter",
});
export const deliveryStateLabels = labels<string>({
  queued: "Queued",
  held: "Held",
  dispatching: "Delivering",
  submitted: "Delivered",
  uncertain: "Checking",
  failed: "Failed",
  cancelled: "Cancelled",
});
export const DORMANT_AFTER_MS = 10 * 60_000;
export const PACKET_MS = 2400;
export const SPEECH_MS = 3600;
/** How long an older bubble takes to step aside once someone else starts talking. */
export const SPEECH_YIELD_MS = 420;
export type Speech = { text: string; startAt: number; until: number; roomId: string; leaveAt?: number };
export const speechEnd = (s: Speech) => Math.min(s.until, s.leaveAt ?? Infinity);

export type VSession = {
  id: string;
  participantId: string;
  provider: string;
  host: string;
  name: string;
  alias: string;
  sameName: boolean;
  execution: string;
  enabled: boolean;
  writable: boolean;
  canCheckUsage?: boolean;
  nativeResume?: {enabled:boolean; revision:number};
  color: string;
  nativeIdentity: string;
  /** Adapter that submits turns natively; absent means the file inbox. */
  adapterId?: string;
  workdir?: string;
  bindingEpoch: number;
  /** Seeded Studio identities (file inbox), not a real Codex/Claude session. */
  demo: boolean;
  /** What the host last said about the execution state, e.g. why a native turn failed. */
  detail?: string;
  checkpoint?: NativeSyncCheckpoint;
  /** Currently bound versioned Agent profile (from `snapshot.sessionAgents`), when agents module is active. */
  boundAgent?: { agentId: string; name: string; revision: number };
};
export type VRoom = {
  marker?: string;
  label: string;
  id: string;
  name: string;
  trustTopology: "shared_boundary" | "personal_team";
  hasExternalReader: boolean;
  members: string[];
  policyRevision: number;
  history: Record<string, import("@keelbay/core").Membership["historyScope"]>;
  mode: WakeMode;
  coordinator: string | null;
  paused: boolean;
  revision: number;
  document: string;
  roundBudget: number;
  messageBudget: number;
  rounds: number;
  autoMessages?: number;
  submitted?: number;
  maxConcurrent: number;
  maxWakeups: number;
  /** Members whose host reports an active turn — automatic wakeups beyond maxConcurrent wait. */
  occupiedSeats?: number;
  /** Agent-caused wakeups spent on the room's active trace. */
  traceWakeups?: number;
  /** Activity buckets (oldest → newest) for the sparkline. */
  pulse: number[];
};
export type VMessage = {
  sourceClipped?: true;
  acceptanceRef?: Message["acceptanceRef"];
  approvalBlocked?: Message["approvalBlocked"];
  assignment?:{workId:string;receipt:boolean;original:string;title?:string};
  id: string;
  sender: string;
  text: string;
  artifacts: Artifact[];
  recipients: string[];
  conversationId: string;
  direct: boolean;
  traceId: string;
  parentId: string | null;
  revision: number;
  at: number;
  demo: boolean;
};
export type VDelivery = {
  canQueueInIde?: boolean;
  overrideOf?: string;
  submissionId?: string;
  channel?: string;
  id: string;
  messageId: string;
  recipient: string;
  roomId: string;
  state: string;
  reason: string;
  messageRevision: number;
  bindingEpoch: number;
  /** When a rate-limited hold is expected to be released automatically. */
  nextAttemptAt?: number;
  /** Adapter detail for a hold, e.g. which process owns the native session. */
  detail?: string;
  /** Compiled-context metadata; the query text itself is fetched when opened. */
  context?: ContextMeta;
  /** Proof that the text reached the native inbox (adapter-level). */
  receipt?: DeliveryReceipt;
  /** Proof that the session's own transcript recorded the input. */
  confirmed?: DeliveryReceipt;
  /** Proof that the agent actually read it (MCP). Absent = delivered but unread. */
  ack?: DeliveryReceipt;
  /** True when the recipient's agent has ever read through the bridge, so "unread" is meaningful. */
  tracksRead: boolean;
};
export type VEvent = {
  id: string;
  seq: number;
  at: number;
  roomId: string | null;
  sessionId: string | null;
  messageId: string | null;
  traceId?: string;
  description: string;
  status: string;
  wait: boolean;
};
export type ArchivedSession = { id: string; name: string; provider: string; host: string; archivedAt: number };
export type Model = {
  inspection?: { id: string; message?: VMessage; deliveries: VDelivery[] };
  sessions: VSession[];
  /** Newest first; kept out of rooms and routing, only listed so they can be restored. */
  archived: ArchivedSession[];
  rooms: VRoom[];
  messages: VMessage[];
  deliveries: VDelivery[];
  events: VEvent[];
  artifacts: Artifact[];
  globalRevision: number;
  globalDocument: string;
  sessionByParticipant: Map<string, string>;
};
export type Packet = { from: string; to: string; roomId: string; startedAt: number; artifact: boolean };

export const ui = {
  snapshot: null as Snapshot | null,
  followContext: undefined as (() => void) | undefined,
  model: null as Model | null,
  connected: false,
  streamOpen: false,
  view: "delivery" as "delivery" | "room" | "chat" | "flow",
  rightTab: "details" as "details" | "reader" | "aside",
  inspectorCollapsed: false,
  selectedWorkId: "",
  selectedWorktreeId: "",
  activeReaderTab: "",
  contextTab: "history" as ContextTab,
  contextProject: "",
  needsYou: null as NeedsYouResult | null,
  sidebarFilter: "all" as "all" | "decisions" | "worktrees",
  selection: { kind: "room", id: "" } as { kind: "room" | "session" | "workspace" | "context"; id: string },
  roomId: "",
  inspector: null as null | { kind: "session" | "message"; id: string },
  traceFilter: "all",
  packets: [] as Packet[],
  receiving: new Map<string, number>(),
  /** Sessions whose agent just read a delivery (agent_ack), until this timestamp. */
  read: new Map<string, number>(),
  speaking: new Map<string, Speech>(),
  freshMessages: new Set<string>(),
  renderedView: "",
  flashedSeq: 0,
  seenSeq: 0,
  animationPaused: motionPreference.matches,
  ruleScope: "room" as "room" | "global",
  ruleRoomId: "",
  ruleRevision: 0,
  hidden: hiddenMessages(),
  nameAction: null as null | ((value: string) => Promise<unknown> | void),
  closeStream: null as null | (() => void),
  demoRunning: false,
  mentionIndex: 0,
  loadingOlder: false,
  /** Direct chat shows either Keelbay messages or the session's own native transcript. */
  chatSource: "keelbay" as "keelbay" | "native",
  native: new Map<string, NativeRecord>(),
};

export const model = () => ui.model!;
// Registration also includes private work products and unsent drafts.
// Unlike the current chat window, the first message link survives paging.
export const sharedFiles = (conversationId: string | undefined) =>
  ui.model?.artifacts.filter(file => file.conversationId === conversationId && file.sourceMessageId) ?? [];
export const session = (id: string) => ui.model?.sessions.find((x) => x.id === id);
/** The direct conversation with a session, once one exists (single source of truth for chat & progress). */
export function directConversationId(sessionId: string) {
  const participant = session(sessionId)?.participantId;
  const snap = ui.snapshot;
  if (!snap || !participant) return undefined;
  const direct = new Set(snap.conversations.filter((c) => c.kind === "direct").map((c) => c.id));
  return snap.memberships.find((m) => direct.has(m.conversationId) && m.participantId === participant)?.conversationId;
}
/** Placeholder when every room is gone (e.g. studio cast retired and no user room yet). */
const EMPTY_ROOM: VRoom = {
  label: "",
  id: "",
  name: "No room yet",
  trustTopology: "shared_boundary",
  hasExternalReader: false,
  members: [],
  policyRevision: 0,
  history: {},
  mode: "swarm",
  coordinator: null,
  paused: false,
  revision: 0,
  document: "",
  roundBudget: DEFAULT_BUDGETS.maxAutoRounds,
  messageBudget: DEFAULT_BUDGETS.agentMessagesPerMinute,
  rounds: 0,
  autoMessages: 0,
  maxConcurrent: DEFAULT_BUDGETS.maxConcurrent,
  maxWakeups: DEFAULT_BUDGETS.maxWakeupsPerTrace,
  traceWakeups: 0,
  pulse: [],
};
export const room = (id = ui.roomId) =>
  ui.model?.rooms.find((x) => x.id === id) ?? ui.model?.rooms[0] ?? EMPTY_ROOM;

/** True when a room currently has active Work, unread deliveries, or pending work questions (`DTS-P-UX-14`). */
export function roomHasActiveWork(roomId: string): boolean {
  const snap = ui.snapshot;
  if (!snap || !roomId) return false;
  return Boolean(
    (snap.roomActiveWorks?.[roomId] ?? 0) > 0 ||
      snap.roomQuestions?.[roomId]?.count ||
      snap.roomDeliveries?.[roomId]?.unreadCount,
  );
}

/** Rooms with active Work default to Delivery; empty/casual rooms may still use optional Room view. */
export function defaultRoomView(roomId: string): "delivery" | "room" {
  return roomHasActiveWork(roomId) ? "delivery" : "room";
}
