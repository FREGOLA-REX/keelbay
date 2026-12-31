import type { AdapterCapabilityFlags, Delivery, HoldReason, Message, NativeEvent, NativeProgress, Session, SubmissionChannel } from "./types.js";

// An omitted adapter selects the file inbox. Only that transport relies
// on a standing client to signal its own execution state.
export const FILE_INBOX_ID = "cli-file-inbox";
export const usesFileInbox = (session: Pick<Session, "adapterId">) =>
  !session.adapterId || session.adapterId === FILE_INBOX_ID;

/** Recheck the original lease immediately before the first externally visible action. */
export type InvocationGuard = () => boolean;
export type InjectResult =
  | { ok: true; proof: "enqueued" | "written" | "submitted"; nativeMessageId?: string; /** Keelbay owns a live turn process until turn-end. */ running?: boolean }
  | { ok: false; error: string; rejectedBeforeStart?: boolean; retryable?: boolean; uncertain?: boolean; hold?: HoldReason; detail?: string };

/**
 * Read-back of one submission whose outcome is unknown.
 * `present`: the native side holds exactly this compiled query. `absent`: legacy negative observation (never authorizes retry by itself). `unknown`: cannot tell yet — keep the delivery uncertain.
 */
export type VerifyResult =
  | {
      status: "present";
      proof?: "enqueued" | "written" | "native_confirmed";
      nativeMessageId?: string;
      /** Only if the host record identifies the exact operation as well as the frozen payload. */
      submissionId?: string;
    }
  | { status: "absent" }
  | { status: "unknown"; error?: string };

/**
 * Whether the native side can take input right now. `busy` keeps the delivery queued in order;
 * any other reason holds it until a later check passes.
 */
export type Readiness = { ready: true } | { ready: false; reason: HoldReason; detail?: string };

/** A transcript record as the adapter read it, before the bus correlates and stores it. */
export type NativeObservation = Pick<NativeEvent, "nativeEventId" | "nativeTime" | "kind" | "text" | "phase"> & {
  /** On a page with unreadable lines, the number preceding this observation
   * on that page, including zero. Missing positions preclude inferred links. */
  pageGapsBefore?: number;
};

/** Textless inputs still end reply inference. They cannot be selected as
 * originals, either from the live timeline or from a historical index. */
export function hasNativeText<T extends Pick<NativeEvent, "kind" | "text">>(
  event: T,
): event is T & { kind: "input" | "output" } {
  return (event.kind === "input" || event.kind === "output") && event.text.length > 0;
}

export type NativeChange = "changed" | "replaced" | "unavailable";
export type NativeCursor = { cursor:number; version?:string; anchor?:string; modifiedAt?:number; length?:number };
export type HistoryPage = NativeCursor & {
  observations: NativeObservation[];
  version:string;
  anchor:string;
  modifiedAt:number;
  length:number;
  gaps:number;
  reset:boolean;
  progress:NativeProgress;
  recentOnly?:boolean;
};
export type NativeReadResult = NativeCursor & Partial<Pick<HistoryPage,"gaps" | "reset" | "progress" | "recentOnly">> & {
  observations: NativeObservation[];
  source: string;
  /** The session's own current title (renamed in its app or by its CLI), when the adapter can read it. */
  title?: string;
};

export type DiscoveredEndpoint = {
  suggestedSessionKey: string;
  provider: string;
  harness: string;
  host: string;
  nativeSessionId: string;
  displayName: string;
  capabilities: AdapterCapabilityFlags;
  /** Adapter that can submit to this endpoint; absent means the file inbox. */
  adapterId?: string;
  workdir?: string;
  updatedAt?: string;
  /** A live interactive process currently owns the native session. */
  attached?: boolean;
};

export interface SessionAdapter {
  readonly id: string;
  readonly capabilities: AdapterCapabilityFlags;

  discover(): Promise<DiscoveredEndpoint[]>;

  readiness?(session: Session, channel?: SubmissionChannel): Promise<Readiness>;

  inject?(session: Session, message: Message, compiledQuery: string, delivery: Delivery, allowed?: InvocationGuard, approvedTools?: () => readonly string[]): Promise<InjectResult>;

  verify?(session: Session, message: Message, compiledContextHash: string, frozenQuery?: string, delivery?: Delivery): Promise<VerifyResult>;

  /** Read native transcript records after `cursor` (0 = adapter decides how much history to import). */
  readNative?(session: Session, cursor: number, checkpoint?:NativeCursor): Promise<NativeReadResult>;
  /** Optional invalidation hints for a verified readNative source. The
   * receiver must re-read through the adapter, including identity checks. */
  watchNative?(source: string, hint: (state: NativeChange) => void): () => void;
  /** Owner-requested historical pages may never count as a live delivery. */
  readHistory?(session:Session, checkpoint?:NativeCursor):Promise<HistoryPage>;

  /** Give the native session this title, the way its own app or CLI renames it. */
  rename?(session: Session, title: string): Promise<void>;

  /**
   * Start a brand-new native session in `workdir`, bound to the Keelbay session id it will be
   * registered under. Its first input arrives as an ordinary delivery.
   */
  createSession?(input: { workdir: string; sessionId: string; title?: string }): Promise<{ nativeSessionId: string; host: string }>;

  /** Answer an approval or question the native session is waiting on; false if it is no longer pending. */
  answer?(requestId: string, answer: ApprovalAnswer): boolean;
}

/** One step of a running turn, as the native host reports it. */
export type LiveStep = {
  id: string;
  kind: "command" | "edit" | "message" | "tool" | "search" | "plan" | "other";
  title: string;
  /** Output tail, diff or text, bounded. */
  detail?: string;
  status: "running" | "done" | "failed" | "declined";
  startedAt?: number;
  endedAt?: number;
};

/** What a session is doing in its current (or last) turn, streamed while it runs. Not persisted. */
export type LiveTurn = {
  sessionId: string;
  turnId: string;
  status: "running" | "done" | "failed" | "interrupted";
  startedAt: number;
  endedAt?: number;
  steps: LiveStep[];
  /** The turn's aggregated diff across all file changes, bounded. */
  diff?: string;
  plan?: Array<{ step: string; status: string }>;
  error?: string;
};

export type ApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";

/** Something a running turn needs the user to approve or answer before it continues. */
export type ApprovalRequest = {
  id: string;
  sessionId: string;
  kind: "command" | "fileChange" | "permissions" | "question";
  requestedAt: string;
  title: string;
  command?: string;
  cwd?: string;
  reason?: string;
  changes?: Array<{ path: string; kind: string; diff: string }>;
  questions?: Array<{ id: string; header: string; question: string; options: string[]; secret: boolean }>;
  decisions: ApprovalDecision[];
};

export type ApprovalAnswer = { decision: ApprovalDecision; answers?: Record<string, string[]> };
