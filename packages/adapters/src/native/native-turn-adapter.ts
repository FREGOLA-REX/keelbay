import { withTranscriptFile, type TranscriptFile } from "./transcript-file.js";
import { lastLine, stderrTail } from "./diagnostics.js";
import { launchAcp } from "./acp.js";
import { realpath } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import type { codexQueue } from "./codex-queue.js";
import { reserveWorkdir, workdirSlot } from "./workdir-lease.js";
import { spawn, type ChildProcess } from "node:child_process";
import {
  type AdapterCapabilityFlags,
  type Delivery,
  type InvocationGuard,
  type InjectResult,
  type Message,
  type NativeUsage,
  type Readiness,
  type Session,
  type SubmissionChannel,
  type VerifyResult,
} from "@keelbay/core";
import {
  TranscriptAdapter,
  type McpLaunch,
  type TranscriptAdapterOptions,
  type TurnEnd,
} from "./transcript-adapter.js";
import { readPolicy, type NativeTurnPolicy } from "./transcripts.js";
import {
  MAX_STDOUT_LINE_BYTES,
  type TurnProgressAdapterEvent,
  type TurnProgressDelta,
} from "./turn-progress.js";

export type { McpLaunch, TurnEnd, TurnProgressAdapterEvent, TurnProgressDelta };

/** One CLI's headless-turn interface: how to resume a session with input on stdin, and how to read its stream. */
export type TurnCli = { textEntries?: boolean; usage?(binary: string): Promise<NativeUsage | undefined> } & (
  | { binary(): Promise<string | undefined>; readOnly: string; queue?: never; protocol?: never }
  | { binary(): Promise<string | undefined>; protocol: "acp"; model?: string; readOnly?: never; queue?: never }
  | {
      protocol?: never;
      readOnly?: never;
      queue?: typeof codexQueue;
      binary(): Promise<string | undefined>;
      args(input: {
        nativeSessionId: string;
        mcp: McpLaunch;
        policy: NativeTurnPolicy;
        approvedTools?: readonly string[];
      }): string[];
      /** One line of the CLI's machine-readable stdout. */
      signal(
        line: Record<string, any>,
      ): { started?: true; failed?: string; approvalBlocked?: Message["approvalBlocked"]; done?: true } | undefined;
      /** Optional pure public-whitelist progress extractor (separate from authoritative signal). */
      progress?(line: Record<string, any>): TurnProgressDelta | TurnProgressDelta[] | undefined;
      /** Rename the native session through the CLI's own mechanism, so its app and CLI show the new title. */
      rename(input: { binary: string; nativeSessionId: string; transcript: string; title: string }): Promise<void>;
    }
);

type Target = { cwd: string; path: string; idle?: boolean };

export type NativeTurnAdapterOptions = TranscriptAdapterOptions & { cli: TurnCli };

/**
 * Submits to a native session by resuming it for one headless turn (the CLI's own
 * `exec resume` / `-p --resume`): the input lands in the real native transcript, the turn runs
 * with the session's own context, and the transcript is read back as proof and as the reply.
 */
export class NativeTurnAdapter extends TranscriptAdapter {
  readonly capabilities: AdapterCapabilityFlags;
  private readonly turns = new Map<
    string,
    {
      child: ChildProcess;
      workdir: string;
      interrupt?: () => void;
      turnRunId?: string;
      conversationId?: string;
      messageId: string;
      epoch: number;
      approvalBlocked?: Message["approvalBlocked"];
    }
  >();

  activeTurn(session: Session, id: string) {
    const turn = this.turns.get(session.id);
    if (!id || turn?.turnRunId !== id || turn.epoch !== (session.bindingEpoch ?? 1)) return;
    return { id, messageId: turn.messageId, approvalBlocked: turn.approvalBlocked };
  }

  /** Return the active turnRunId for a session (optionally filtered to a conversation), even before first stdout. */
  activeTurnRunId(sessionId: string, conversationId?: string): string | undefined {
    const turn = this.turns.get(sessionId);
    if (!turn?.turnRunId) return undefined;
    if (conversationId && turn.conversationId && turn.conversationId !== conversationId) return undefined;
    return turn.turnRunId;
  }

  constructor(private readonly options: NativeTurnAdapterOptions) {
    super(options);
    const cli = options.cli;
    this.capabilities = {
      discover: true,
      read: true,
      write: !cli.readOnly && !cli.protocol,
      idleSignal: true,
      tail: true,
      // Truthful capability probing (`§6.6`): never fake createSession=true; cleanly fall back to manual attach.
      createSession: false,
      streamProgress: Boolean(cli.protocol === "acp" || ("progress" in cli && cli.progress)),
      attachWorktree: !cli.readOnly && !cli.protocol,
      uploadArtifacts: !cli.readOnly && !cli.protocol,
      maxConcurrentPerWorkdir: 1,
      channels: cli.readOnly || cli.protocol ? [] : cli.queue ? ["headless_resume", "ide_queue"] : ["headless_resume"],
    };
  }

  /** Discovery never opts an existing record into native execution. */
  canOfferResume(session: Session) {
    return (
      this.options.cli.protocol === "acp" &&
      session.adapterId === this.id &&
      session.provider === this.provider &&
      session.host === "terminal" &&
      !!session.workdir
    );
  }

  canCheckUsage(session: Session) {
    return !!this.options.cli.usage && session.adapterId === this.id && session.provider === this.provider &&
      !session.archivedAt && session.communicationEnabled && this.channelsFor(session).includes("headless_resume");
  }

  // This is the CLI's current account, not the historical session. Never
  // resume the thread or pass a work directory, prompt or turn credential.
  private checking?: Promise<NativeUsage | undefined>;
  checkUsage() {
    const { cli } = this.options;
    return this.checking ??= this.binary().then(binary => binary ? cli.usage?.(binary) : undefined)
      .catch(() => undefined).finally(() => { this.checking = undefined; });
  }

  channelsFor(session: Session): readonly SubmissionChannel[] {
    if (this.canOfferResume(session) && session.nativeResume?.enabled) return ["headless_resume"];
    return this.capabilities.channels ?? [];
  }

  async verifiedResume(session: Session) {
    return (
      this.canOfferResume(session) && !!(await this.binary()) && !!(await this.target(session).catch(() => undefined))
    );
  }

  protected binary() {
    return this.options.cli.binary();
  }

  isRunning(sessionId: string) {
    return this.turns.has(sessionId);
  }

  workdirSlot(session: Session) {
    if (session.workdir && this.channelsFor(session)[0] === "headless_resume") return workdirSlot(session.workdir);
  }

  occupiesWorkdir(key: string) {
    for (const turn of this.turns.values()) if (turn.workdir === key) return true;
    return false;
  }

  protected ownReadiness(session: Session): Readiness | undefined {
    if (this.options.cli.protocol === "acp" && !this.channelsFor(session).length)
      return { ready: false, reason: "readonly", detail: "This native conversation is read-only." };
    if (this.options.cli.readOnly) return { ready: false, reason: "readonly", detail: this.options.cli.readOnly };
    if (this.turns.has(session.id)) return { ready: false, reason: "busy", detail: "a Keelbay turn is running" };
    return undefined;
  }

  protected ownChildPids() {
    return [...this.turns.values()].flatMap(({ child }) => (child.pid ? [child.pid] : []));
  }

  protected renameNative({
    binary,
    session,
    transcript,
    title,
  }: {
    binary: string;
    session: Session;
    transcript: string;
    title: string;
  }) {
    if (this.options.cli.readOnly !== undefined) throw new Error(this.options.cli.readOnly);
    if (this.options.cli.protocol === "acp") throw Error("Native rename is unavailable for this host");
    return this.options.cli.rename({ binary, nativeSessionId: session.nativeIdentity, transcript, title });
  }

  private async withTarget<T>(session: Session, use: (target: Target, file: TranscriptFile) => Promise<T>) {
    const workdir = session.workdir;
    if (!workdir || session.provider !== this.provider || !/^[\w-]+$/.test(session.nativeIdentity)) return;
    const path = await this.transcript(session);
    if (!path) return;
    return withTranscriptFile(path, async file => {
      const meta = await this.checkIdentity(session, file);
      if (!meta.workdir) return;
      const cwd = await realpath(workdir);
      if ((await realpath(meta.workdir)) !== cwd) return;
      if (this.options.cli.protocol === "acp" && (meta.host !== "terminal" || meta.idle === undefined)) return;
      return use({ cwd, path, idle: meta.idle }, file);
    });
  }

  private target(session: Session) {
    return this.withTarget(session, async target => target);
  }

  override async readiness(session: Session, channel?: SubmissionChannel): Promise<Readiness> {
    const ready = await super.readiness(session, channel);
    if (!ready.ready) return ready;
    if (channel && !this.channelsFor(session).includes(channel)) return { ready: false, reason: "unsupported_adapter" };
    const target = await this.target(session).catch(() => undefined);
    if (!target)
      return { ready: false, reason: "identity_changed", detail: "Native session or directory does not match" };
    if (target.idle === false)
      return { ready: false, reason: "attached", detail: "The native host has not reported this session idle" };
    if (channel === "ide_queue") return ready;
    try {
      const lease = reserveWorkdir(target.cwd);
      if (!lease) return { ready: false, reason: "workdir_busy" };
      lease.close();
      return ready;
    } catch {
      return { ready: false, reason: "workdir_unavailable", detail: "Cannot reserve the native working directory" };
    }
  }

  async verify(
    session: Session,
    message: Message,
    _hash?: string,
    frozenQuery?: string,
    delivery?: Delivery,
  ): Promise<VerifyResult> {
    const result = await this.withTarget(session, async (target, file) => {
      if (delivery?.channel === "ide_queue" && delivery.submissionId && frozenQuery && this.options.cli.queue) {
        const binary = await this.binary();
        if (binary) {
          const queue = await this.options.cli.queue.verify({
            binary, cwd: target.cwd, threadId: session.nativeIdentity, submissionId: delivery.submissionId, query: frozenQuery,
          });
          if (queue.status === "present") return queue;
        }
      }
      return this.verifyTranscript(file, session, message, frozenQuery);
    }).catch(() => undefined);
    return result ?? { status: "unknown", error: "unverified_native_target" };
  }

  async inject(
    session: Session,
    message: Message,
    compiledQuery: string,
    delivery?: Delivery,
    allowed?: InvocationGuard,
    approvedTools?: () => readonly string[],
  ): Promise<InjectResult> {
    const cli = this.options.cli;
    const refused = (hold: string, error: string): InjectResult => ({
      ok: false,
      rejectedBeforeStart: true,
      hold,
      error,
    });
    if (cli.readOnly !== undefined) return refused("readonly", cli.readOnly);
    if (
      cli.protocol === "acp" &&
      (!this.channelsFor(session).length || !delivery?.submissionId || !allowed || !approvedTools)
    )
      return refused("readonly", "A verified, explicitly enabled session is required");
    const binary = await cli.binary();
    if (!binary) return refused("offline", `${this.provider} CLI not found`);
    const target = await this.withTarget(session, async (identity, file) => ({
      ...identity,
      policy: cli.protocol || delivery?.channel === "ide_queue" ? {} : await readPolicy(this.options.dialect, file),
    })).catch(() => undefined);
    if (!target) return refused("identity_changed", "Native session or directory does not match");
    if (target.idle === false) return refused("attached", "Native session is busy");
    const turnRunId = delivery?.submissionId;
    const attemptId = delivery?.id ?? turnRunId ?? `${session.id}:${message.id}`;
    const bindingEpoch = session.bindingEpoch ?? 1;
    const membershipEpoch = delivery?.membershipEpoch;
    const conversationId = delivery?.conversationId ?? message.conversationId;
    const emitProgress = (delta: TurnProgressDelta, deliveryConfirmed: boolean, bypassGuard = false) => {
      if (!turnRunId) return;
      // Note: MemoryBus's InvocationGuard `allowed()` checks `delivery.state === "dispatching"`,
      // which transitions to `"submitted"` right after start confirmation. Post-start live
      // revocation is enforced synchronously by TurnProgressHub.isTurnAllowed + bus revocation hooks.
      if (!bypassGuard && !deliveryConfirmed && allowed && !allowed()) return;
      this.emitTurnProgress({
        sessionId: session.id,
        conversationId,
        messageId: message.id,
        turnRunId,
        attemptId,
        bindingEpoch,
        ...(membershipEpoch !== undefined ? { membershipEpoch } : {}),
        deliveryConfirmed,
        delta,
        at: Date.now(),
      });
    };
    if (delivery?.channel === "ide_queue") {
      if (!cli.queue || !turnRunId || !allowed || !allowed() || message.dispatch)
        return refused("queue_unavailable", "A queue submission requires a valid lease and a plain message");
      return cli.queue.submit(
        { binary, cwd: target.cwd, threadId: session.nativeIdentity, submissionId: turnRunId, query: compiledQuery },
        allowed,
      );
    }
    if (delivery?.channel && delivery.channel !== "headless_resume")
      return refused("unsupported_adapter", "Unsupported channel");
    const mcp = {
      command: this.options.mcp.command,
      args: [
        ...this.options.mcp.args, "--session", session.id, ...(turnRunId ? ["--turn", turnRunId] : []),
        ...(turnRunId && message.dispatch && cli.textEntries ? ["--text-entries"] : []),
      ],
    };
    const { policy } = target;
    if (this.turns.has(session.id)) return refused("busy", "Turn already running");
    let lease: ReturnType<typeof reserveWorkdir>;
    try {
      lease = reserveWorkdir(target.cwd);
    } catch {
      return refused("workdir_unavailable", "Could not lock the working directory");
    }
    if (!lease) return refused("workdir_busy", "Another native turn holds this directory");
    let child: ChildProcess;
    try {
      if (allowed && !allowed()) {
        lease.close();
        return refused("permission_changed", "Admission expired");
      }
      if (cli.protocol === "acp") {
        const held = lease;
        const turn = launchAcp({
          binary,
          sessionId: session.nativeIdentity,
          model: cli.model,
          path: target.path,
          directory: held,
          query: compiledQuery,
          mcp,
          dialect: this.options.dialect,
          timeout: this.options.startTimeoutMs ?? 60_000,
          allowed: allowed!,
          tools: approvedTools!,
          checkTarget: async () => {
            const active = await this.target(session);
            return active?.path === target.path && active.cwd === held.cwd && active.idle === true;
          },
          onProgress: (delta, deliveryConfirmed) => {
            emitProgress(delta, deliveryConfirmed, delta.kind === "uncertain_delivery");
          },
        });
        this.turns.set(session.id, {
          child: turn.child,
          workdir: held.key,
          interrupt: turn.interrupt,
          turnRunId,
          conversationId,
          messageId: message.id,
          epoch: session.bindingEpoch ?? 1,
        });
        const ended = turn.ended.then(({ invoked, error, reason }) => {
          this.turns.delete(session.id);
          held.close();
          if (invoked) this.turnEnded(session.id, !error, error, turnRunId, message.id, reason);
        });
        // Never translate a failure after the prompt into a pre-send
        // refusal. Only a synchronous spawn failure is known to be absent.
        return turn.started.then(async (result) => {
          if (!result.ok) await ended;
          return result;
        });
      }
      child = spawn(
        binary,
        cli.args({
          nativeSessionId: session.nativeIdentity,
          mcp,
          policy,
          approvedTools: turnRunId ? approvedTools?.() : undefined,
        }),
        {
          cwd: lease.cwd,
          detached: true,
          stdio: ["pipe", "pipe", "pipe", lease.fd],
          env: process.env,
        },
      );
    } catch {
      lease.close();
      return refused("offline", "Could not start the native CLI");
    }
    this.turns.set(session.id, {
      child,
      workdir: lease.key,
      turnRunId,
      conversationId,
      messageId: message.id,
      epoch: bindingEpoch,
    });
    emitProgress({ kind: "stage", stage: "waiting_host" }, false);
    let writerRefused = false;
    let rejected = false;
    let producedOutput = false;
    let started = false;
    let failure: string | undefined;
    const stderr = stderrTail(child.stderr!);
    const decoder = new StringDecoder("utf8");
    const streamedItemIds = new Set<string>();
    let buffered = "";
    let bufferedBytes = 0;
    let discardingOversizedLine = false;
    let stdoutFlushed = false;

    const handleStdoutLine = (rawLine: string, resolveStart: (value: "started" | "exited" | "timeout") => void, timer: NodeJS.Timeout) => {
      const line = rawLine.trim();
      if (!line.startsWith("{")) return;
      let record: Record<string, any>;
      try {
        record = JSON.parse(line);
      } catch {
        return;
      }
      const signal = cli.signal(record);
      if (signal?.failed) failure = signal.failed;
      if (signal?.approvalBlocked) {
        const current = this.turns.get(session.id);
        if (current?.child === child) current.approvalBlocked ??= signal.approvalBlocked;
      }
      if (signal?.started && !started) {
        started = true;
        clearTimeout(timer);
        emitProgress({ kind: "stage", stage: "running_silent" }, true);
        resolveStart("started");
      }
      if (cli.progress && this.turns.get(session.id)?.child === child && (started || !allowed || allowed())) {
        const extracted = cli.progress(record);
        if (extracted) {
          const deltas = Array.isArray(extracted) ? extracted : [extracted];
          for (const delta of deltas) {
            if (delta.kind === "text_delta" && delta.itemId) {
              if (delta.isFinalItemText && streamedItemIds.has(delta.itemId)) continue;
              if (!delta.isFinalItemText) streamedItemIds.add(delta.itemId);
            }
            emitProgress(delta, started);
          }
        }
      }
    };

    const startWait = new Promise<"started" | "exited" | "timeout">((resolve) => {
      const timer = setTimeout(() => resolve("timeout"), this.options.startTimeoutMs ?? 60_000);
      const consumeDecoded = (piece: string) => {
        if (!piece) return;
        let offset = 0;
        while (offset < piece.length) {
          const nl = piece.indexOf("\n", offset);
          if (discardingOversizedLine) {
            if (nl < 0) return;
            discardingOversizedLine = false;
            buffered = "";
            bufferedBytes = 0;
            offset = nl + 1;
            continue;
          }
          if (nl < 0) {
            const tail = piece.slice(offset);
            const tailBytes = Buffer.byteLength(tail, "utf8");
            if (bufferedBytes + tailBytes > MAX_STDOUT_LINE_BYTES) {
              discardingOversizedLine = true;
              buffered = "";
              bufferedBytes = 0;
              return;
            }
            buffered += tail;
            bufferedBytes += tailBytes;
            return;
          }
          const segment = piece.slice(offset, nl);
          const segmentBytes = Buffer.byteLength(segment, "utf8");
          offset = nl + 1;
          if (bufferedBytes + segmentBytes > MAX_STDOUT_LINE_BYTES) {
            buffered = "";
            bufferedBytes = 0;
            continue;
          }
          const fullLine = buffered + segment;
          buffered = "";
          bufferedBytes = 0;
          handleStdoutLine(fullLine, resolve, timer);
        }
      };
      const flushStdout = () => {
        if (stdoutFlushed) return;
        stdoutFlushed = true;
        consumeDecoded(decoder.end());
        if (!discardingOversizedLine && buffered.trim().length > 0) {
          const tail = buffered;
          buffered = "";
          bufferedBytes = 0;
          handleStdoutLine(tail, resolve, timer);
        }
      };
      child.stdout!.on("data", (chunk: Buffer | string) => {
        producedOutput = true;
        consumeDecoded(typeof chunk === "string" ? chunk : decoder.write(chunk));
      });
      child.stdout!.on("end", flushStdout);
      child.on("error", (error) => {
        failure = error.message;
      });
      child.on("close", (code) => {
        flushStdout();
        const thread = session.nativeIdentity;
        const diagnostic = stderr().trimEnd().split("\n").at(-1);
        writerRefused =
          this.provider === "codex" &&
          !producedOutput &&
          !failure &&
          code === 1 &&
          diagnostic ===
            `Error: thread/resume: thread/resume failed: thread ${thread} already has an active writer (code -32600)`;
        rejected =
          this.provider === "codex" &&
          !producedOutput &&
          !failure &&
          code === 1 &&
          diagnostic === `Error: thread/resume failed: no rollout found for thread id ${thread}`;
        clearTimeout(timer);
        resolve("exited");
      });
    });

    child.on("close", (code) => {
      const blocked = this.turns.get(session.id)?.approvalBlocked;
      this.turns.delete(session.id);
      lease.close();
      const error = failure ?? (code === 0 ? undefined : lastLine(stderr()) || `${this.provider} exited with ${code}`);
      // Writer lock refused the resume: no Keelbay turn ever started, so don't report a failed turn.
      if (writerRefused) return;
      this.turnEnded(session.id, !error, error, turnRunId, message.id, blocked ? "approval_required" : undefined);
    });
    child.stdin!.on("error", () => {
      // the CLI exited before reading stdin; reported through `close`
    });
    child.stdin!.end(compiledQuery);

    const outcome = await startWait;
    if (outcome === "started")
      return { ok: true, proof: "submitted", nativeMessageId: session.nativeIdentity, running: true };
    if (outcome === "exited") {
      const error = failure ?? (lastLine(stderr()) || `${this.provider} exited before the turn started`);
      if (writerRefused) {
        return {
          ok: false,
          hold: "attached",
          rejectedBeforeStart: true,
          detail: "another client holds this thread's writer; Keelbay will retry when it can take the turn",
          error: `thread/resume refused: thread ${session.nativeIdentity} already has an active writer (code -32600)`,
        };
      }
      if (rejected) return { ok: false, error, retryable: false };
      return { ok: false, error, uncertain: true };
    }
    // Still running but silent: the input may or may not be in the transcript yet; read-back decides.
    return { ok: false, uncertain: true, error: "the turn did not report a start in time" };
  }

  /** Stop a running Keelbay turn (the CLI's own interrupt first). */
  interrupt(sessionId: string): boolean {
    const turn = this.turns.get(sessionId);
    if (turn?.interrupt) {
      turn.interrupt();
      return true;
    }
    const child = turn?.child;
    if (!child) return false;
    const signalGroup = (sig: NodeJS.Signals) => {
      if (child.pid) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          /* not a process group leader or already exited */
        }
      }
      try {
        child.kill(sig);
      } catch {
        /* already exited */
      }
    };
    signalGroup("SIGINT");
    setTimeout(() => {
      if (this.turns.get(sessionId)?.child === child) signalGroup("SIGTERM");
    }, 3000).unref();
    setTimeout(() => {
      if (this.turns.get(sessionId)?.child === child && child.exitCode === null && child.signalCode === null) {
        signalGroup("SIGKILL");
      }
    }, 6000).unref();
    return true;
  }
}
