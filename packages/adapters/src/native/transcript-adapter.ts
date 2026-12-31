import { withTranscriptFile, type TranscriptFile } from "./transcript-file.js";
import { watch } from "node:fs";
import { stat } from "node:fs/promises";
import { markedMessageIds } from "@keelbay/core";
import type {
  AdapterCapabilityFlags,
  Delivery,
  DiscoveredEndpoint,
  InjectResult,
  Message,
  NativeChange,
  NativeStop,
  NativeCursor,
  NativeReadResult,
  Readiness,
  Session,
  SessionAdapter,
  SubmissionChannel,
  VerifyResult,
} from "@keelbay/core";
import { processTable } from "../cli/process-discovery.js";
import { openTranscripts } from "./open-transcripts.js";
import { readPage } from "./history-reader.js";
import { turnState, type TranscriptDialect } from "./transcripts.js";
import type { TurnProgressAdapterEvent } from "./turn-progress.js";

/** How Keelbay's MCP server is started inside a turn, so the agent can answer through Keelbay. */
export type McpLaunch = { command: string; args: string[] };

export type TurnEnd = { sessionId: string; turnRunId?: string; messageId?: string; stop?: NativeStop; ok: boolean; error?: string };

export type TranscriptAdapterOptions = {
  id: string;
  dialect: TranscriptDialect;
  /** Keelbay MCP server launch; `--session <id>` is appended per session. */
  mcp: McpLaunch;
  onTurnEnd: (end: TurnEnd) => void;
  /** Optional non-authoritative live progress observer (transient Lane 2 only). */
  onTurnProgress?: (event: TurnProgressAdapterEvent) => void;
  /** How long a turn may take to report it started before the submission counts as uncertain. */
  startTimeoutMs?: number;
  /** A transcript written this recently by someone else means an interactive client is using it. */
  recentWriteMs?: number;
  /**
   * A turn left open with no live process holding the session and no write for this long was
   * abandoned (a crashed client), not running.
   */
  staleTurnMs?: number;
  discoverLimit?: number;
};

/** History imported when a session is first read: enough to show where the conversation is. */
const INITIAL_HISTORY = 20;

/**
 * A native CLI session Keelbay drives through the CLI and reads back from its on-disk transcript.
 * Subclasses decide how a turn runs; discovery, readiness, read-back, proof and titles are shared.
 *
 * A read-only viewer does not own an idle conversation. Some clients
 * retain write access between turns, even when the last turn is closed.
 */
export abstract class TranscriptAdapter implements SessionAdapter {
  readonly id: string;
  abstract readonly capabilities: AdapterCapabilityFlags;
  private readonly historical = new Map<string, { path: string; version: string; identity: string; epoch: number }>();
  /** When our own last turn on a session ended — its transcript writes are not someone else's. */
  private readonly lastTurnEnd = new Map<string, number>();
  private readonly titles = new Map<string, { source: string; mtime: number; title?: string }>();
  private progressListener?: (event: TurnProgressAdapterEvent) => void;

  constructor(protected readonly base: TranscriptAdapterOptions) {
    this.id = base.id;
    this.progressListener = base.onTurnProgress;
  }

  /** Attach a transient progress listener if the adapter was not constructed with one. */
  setProgressListener(listener: (event: TurnProgressAdapterEvent) => void) {
    this.progressListener ??= listener;
  }

  protected emitTurnProgress(event: TurnProgressAdapterEvent) {
    this.progressListener?.(event);
  }

  get provider() {
    return this.base.dialect.provider;
  }

  /** Where the CLI is, or undefined when it is not installed. */
  protected abstract binary(): Promise<string | undefined>;
  /** Whether Keelbay is running a turn on the session right now. */
  abstract isRunning(sessionId: string): boolean;
  /** Stop a running Keelbay turn. */
  abstract interrupt(sessionId: string): boolean;
  abstract inject(session: Session, message: Message, compiledQuery: string, delivery?: Delivery): Promise<InjectResult>;
  /** Rename through the CLI's own mechanism. */
  protected abstract renameNative(input: { binary: string; session: Session; transcript: string; title: string }): Promise<void>;
  /** Processes that are Keelbay's own (its turns), never "another client". */
  protected abstract ownChildPids(): number[];
  /** Readiness only the subclass knows (its own turn in flight); undefined to continue the shared checks. */
  protected ownReadiness(_session: Session): Readiness | undefined {
    return undefined;
  }

  async discover(): Promise<DiscoveredEndpoint[]> {
    const { dialect } = this.base;
    const paths = await dialect.recent(this.base.discoverLimit ?? 40);
    const attached = await openTranscripts(paths, this.ownPids());
    const out: DiscoveredEndpoint[] = [];
    const seen = new Set<string>();
    for (const path of paths) {
      const info = await dialect.describe(path).catch(() => undefined);
      if (!info || seen.has(info.nativeSessionId)) continue;
      // `recent` is newest-first; skip older rollouts / forks of the same thread.
      seen.add(info.nativeSessionId);
      out.push({
        suggestedSessionKey: `${dialect.provider}:${info.nativeSessionId}`,
        provider: dialect.provider,
        harness: "cli",
        host: info.host,
        nativeSessionId: info.nativeSessionId,
        displayName: info.title || `${dialect.provider} · ${info.nativeSessionId.slice(0, 8)}`,
        capabilities: this.capabilities,
        adapterId: this.id,
        workdir: info.workdir,
        updatedAt: info.updatedAt,
        attached: attached.has(path),
      });
    }
    return out;
  }

  async readiness(session: Session, channel?: SubmissionChannel): Promise<Readiness> {
    const own = this.ownReadiness(session);
    if (own) return own;
    if (!(await this.binary())) return { ready: false, reason: "offline", detail: `${this.provider} CLI not found` };
    if (!session.workdir || !(await stat(session.workdir).catch(() => undefined)))
      return { ready: false, reason: "offline", detail: `working directory missing: ${session.workdir ?? "(none)"}` };
    const path = await this.transcript(session);
    if (!path) return { ready: false, reason: "offline", detail: "native session transcript not found" };
    if (channel === "ide_queue") return { ready: true };
    const elsewhere = await this.busyElsewhere(session, path);
    if (elsewhere) return { ready: false, reason: "attached", detail: elsewhere };
    return { ready: true };
  }

  async rename(session: Session, title: string): Promise<void> {
    const binary = await this.binary();
    if (!binary) throw new Error(`${this.provider} CLI not found`);
    const transcript = await this.transcript(session);
    if (!transcript) throw new Error("native session transcript not found");
    await withTranscriptFile(transcript, file => this.checkIdentity(session, file));
    await this.renameNative({ binary, session, transcript, title });
    this.titles.delete(session.nativeIdentity);
  }

  /** A read-back must use the same file as the verified target. */
  protected async verifyTranscript(file: TranscriptFile, session: Session, message: Message, frozenQuery?: string): Promise<VerifyResult> {
    let cursor: NativeCursor = { cursor: 0 };
    for (;;) {
      const page = await readPage(this.base.dialect, file, cursor);
      if (page.reset) return { status: "unknown" };
      const hit = page.observations.find(o => o.kind === "input" && markedMessageIds(o.text).includes(message.id) &&
        (!frozenQuery || frozenQuery === o.text));
      if (hit) return { status: "present", proof: "native_confirmed", nativeMessageId: hit.nativeEventId };
      if (page.progress !== "more") break;
      cursor = page;
    }
    return { status: "unknown", error: this.isRunning(session.id) ? "turn still starting" : "no conclusive transcript evidence" };
  }

  protected async checkIdentity(session: Session, file: TranscriptFile) {
    const metadata = await this.base.dialect.describe(file.path, file);
    if (!metadata || metadata.nativeSessionId !== session.nativeIdentity || this.provider !== session.provider)
      throw new Error("native_identity_changed");
    return metadata;
  }

  async readHistory(session: Session, checkpoint?: NativeCursor) {
    // A cached continuation belongs to one binding and one file version.
    const cache = this.historical.get(session.id);
    const resume = cache && checkpoint?.version === cache.version && checkpoint.cursor < (checkpoint.length ?? 0) &&
      cache.identity === session.nativeIdentity && cache.epoch === (session.bindingEpoch ?? 1);
    const path = resume ? cache.path : await this.transcript(session);
    if (!path) throw new Error("native_session_unavailable");
    const page = await withTranscriptFile(path, async file => {
      if (!resume) await this.checkIdentity(session, file);
      const result = await readPage(this.base.dialect, file, checkpoint);
      // The history job needs the reset signal to invalidate old grants,
      // never bytes from a replacement under the previous selection.
      return result.reset ? { ...result, observations: [] } : result;
    });
    if (!page.reset && page.progress === "more")
      this.historical.set(session.id, { path, version: page.version, identity: session.nativeIdentity, epoch: session.bindingEpoch ?? 1 });
    else this.historical.delete(session.id);
    return page;
  }

  watchNative(source: string, hint: (state: NativeChange) => void) {
    // Watch the selected record only. A rename can leave a watch attached
    // to the old inode. Never follow a new path supplied by the OS event.
    const watcher = watch(source, { persistent: false }, (event) => hint(event === "rename" ? "replaced" : "changed"));
    watcher.on("error", () => hint("unavailable"));
    return () => watcher.close();
  }

  async readNative(session: Session, cursor: number, checkpoint?:NativeCursor): Promise<NativeReadResult> {
    const path = await this.transcript(session);
    if (!path) throw new Error("native session transcript not found");
    const { read, title } = await withTranscriptFile(path, async file => {
      const read = await readPage(this.base.dialect, file, checkpoint ?? { cursor }, cursor === 0);
      if (!checkpoint?.version || read.reset) await this.checkIdentity(session, file);
      return { read, title: await this.title(session, file, !!read.reset) };
    });
    this.titles.set(session.nativeIdentity, title);
    const observations = cursor === 0 || read.reset ? lastMessages(read.observations, INITIAL_HISTORY) : read.observations;
    return {
      ...read, observations, source: path, title: title.title,
      recentOnly: !!read.recentOnly || observations.length < read.observations.length,
    };
  }

  /** A Keelbay turn ended: its writes are Keelbay's own, and the bus hears how it went. */
  protected turnEnded(sessionId: string, ok: boolean, error?: string, turnRunId?: string, messageId?: string, stop?: NativeStop) {
    this.lastTurnEnd.set(sessionId, Date.now());
    this.base.onTurnEnd({ sessionId, ok, error, ...(stop ? { stop } : {}), ...(turnRunId ? { turnRunId, messageId } : {}) });
  }

  protected async transcript(session: Session): Promise<string | undefined> {
    // Always re-locate: Codex can switch to a newer forked rollout while we still hold the old path.
    return this.base.dialect.locate(session.nativeIdentity);
  }

  /** The native title, re-read only when the file it lives in changed. */
  private async title(session: Session, file: TranscriptFile, reset: boolean) {
    const { path } = file;
    const { dialect } = this.base;
    const source = dialect.titleSource(path);
    const mtime = source === path ? file.initial.mtimeMs : (await stat(source).catch(() => undefined))?.mtimeMs ?? 0;
    const cached = this.titles.get(session.nativeIdentity);
    if (!reset && cached?.source === source && cached.mtime === mtime) return cached;
    const title = await dialect.title(path, session.nativeIdentity, file).catch(() => undefined);
    return { source, mtime, title };
  }

  /** Host activity can delay a resume. It cannot prove that anything was
   * submitted or authorize a switch to another channel. */
  private async busyElsewhere(session: Session, path: string): Promise<string | undefined> {
    if (this.provider === "codex" && (await openTranscripts([path], this.ownPids(), "codex")).has(path))
      return "Codex still has this conversation open for writing. Keelbay will check again automatically.";
    const info = await stat(path).catch(() => undefined);
    if (!info || info.mtimeMs <= (this.lastTurnEnd.get(session.id) ?? 0) + 2000) return undefined;
    const quiet = Date.now() - info.mtimeMs;
    if (quiet < (this.base.recentWriteMs ?? 15_000)) return "written moments ago by another client";
    if ((await turnState(this.base.dialect, path)) !== "open") return undefined;
    const holder = await this.holder(session, path);
    if (holder) return `a turn is running in pid ${holder}`;
    if (quiet < (this.base.staleTurnMs ?? 30 * 60_000)) return "a turn is running in another client";
    return undefined;
  }

  /** A live process other than Keelbay with the transcript open or naming the session. */
  private async holder(session: Session, path: string): Promise<number | undefined> {
    const open = await openTranscripts([path], this.ownPids());
    if (open.has(path)) return open.get(path);
    const own = this.ownPids();
    return (await processTable()).find(
      (p) => !own.has(p.pid) && !p.exiting && p.commandLine.includes(session.nativeIdentity) && /codex|claude/i.test(p.commandLine),
    )?.pid;
  }

  private ownPids() {
    return new Set([process.pid, ...this.ownChildPids()]);
  }
}

function lastMessages<T extends { kind: string }>(observations: T[], count: number): T[] {
  let from = observations.length;
  while (from > 0 && count > 0) {
    const kind = observations[--from]!.kind;
    if (kind === "input" || kind === "output") count--;
  }
  return observations.slice(from);
}
