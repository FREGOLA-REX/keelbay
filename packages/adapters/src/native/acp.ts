import { acpFailure, stderrTail } from "./diagnostics.js";
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { isDeepStrictEqual } from "node:util";
import type { InjectResult, InvocationGuard, NativeStop } from "@keelbay/core";
import type { McpLaunch } from "./transcript-adapter.js";
import { readPage } from "./history-reader.js";
import type { TranscriptDialect } from "./transcripts.js";
import {
  MAX_PLAN_ITEMS,
  MAX_STDOUT_LINE_BYTES,
  normalizeToolStatus,
  sanitizePlanTitle,
  sanitizeToolName,
  type TurnProgressDelta,
} from "./turn-progress.js";

export const acpArguments = [
      "acp",
      "--stdio",
      "--process-per-session",
      "--sandbox",
      "--include-default-customizations=false",
      "--disable-telemetry",
    ];

type Input = {
  binary: string;
  sessionId: string;
  model?: string;
  directory: { cwd: string; fd: number };
  path: string;
  query: string;
  mcp: McpLaunch;
  dialect: TranscriptDialect;
  timeout: number;
  allowed: InvocationGuard;
  checkTarget: () => Promise<boolean>;
  tools: () => readonly string[];
  onProgress?: (delta: TurnProgressDelta, deliveryConfirmed: boolean) => void;
};
type End = { invoked: boolean; error?: string; reason?: NativeStop };
type Frame = Record<string, any>;

const CHECK_MS = 120;
const SHUTDOWN_MS = 2_000;
const MAX_FRAME = MAX_STDOUT_LINE_BYTES;
const MAX_TURN_MS = 60 * 60_000;
const denied = (hold: string, error: string): InjectResult => ({ ok: false, hold, error, rejectedBeforeStart: true });

// ACP is a request protocol, unlike the line-oriented exec CLIs. Session
// loading replays old messages. Neither a replay nor tool progress proves
// that the new prompt entered the native conversation.
export function launchAcp(input: Input) {
  const { sessionId, path, directory, query } = input;
  const before = statSync(path);
  const child = spawn(
    input.binary,
    acpArguments,
    {
      cwd: directory.cwd,
      stdio: ["pipe", "pipe", "pipe", directory.fd],
      detached: true,
    },
  );
  let phase: "initialize" | "load" | "select" | "checking" | "prompt" | "closing" = "initialize";
  let invoked = false,
    closed = false,
    error: string | undefined;
  let finished = false;
  let deliveryConfirmed = false;
  let uncertainNotified = false;
  let reason: NativeStop | undefined;
  const emitProgress = (delta: TurnProgressDelta, bypassFence = false) => {
    if (!input.onProgress) return;
    if (
      !bypassFence &&
      (phase !== "prompt" || !invoked || closed || finished || !(deliveryConfirmed ? input.tools().length > 0 : input.allowed()))
    ) {
      return;
    }
    input.onProgress(delta, deliveryConfirmed);
  };
  const emitUncertain = (detail?: string) => {
    if (uncertainNotified) return;
    uncertainNotified = true;
    emitProgress({ kind: "uncertain_delivery", error: detail }, true);
  };
  let resolveStart!: (result: InjectResult) => void, resolveEnd!: (result: End) => void;
  const started = new Promise<InjectResult>((resolve) => {
    resolveStart = resolve;
  });
  const ended = new Promise<End>((resolve) => {
    resolveEnd = resolve;
  });
  const calls = new Map<string, Frame>();
  let first: InjectResult | undefined, timer: NodeJS.Timeout | undefined, scan: NodeJS.Timeout | undefined;
  let kill: NodeJS.Timeout | undefined, force: NodeJS.Timeout | undefined;
  const settle = (outcome: InjectResult) => {
    if (first) return;
    first = outcome;
    clearTimeout(timer);
    clearTimeout(scan);
    resolveStart(outcome);
    if (outcome.ok && !closed) timer = setTimeout(() => stop("Antigravity turn expired"), MAX_TURN_MS);
  };
  const send = (frame: Frame) => {
    if (!child.stdin!.writable) throw Error("ACP input closed");
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  };
  const terminate = (signal: NodeJS.Signals) => {
    if (child.pid && !closed)
      try {
        process.kill(-child.pid, signal);
      } catch {
        /* Already exited. */
      }
  };
  const stop = (reason?: string, hold = "native_unavailable") => {
    if (closed || phase === "closing") return;
    phase = "closing";
    error ??= reason;
    if (!invoked) settle(denied(hold, error ?? "Antigravity stopped before receiving the message"));
    if (invoked && !finished) {
      try {
        send({ method: "session/cancel", params: { sessionId } });
      } catch {
        /* Broken pipe. */
      }
    }
    child.stdin!.end();
    kill = setTimeout(() => terminate("SIGTERM"), SHUTDOWN_MS);
    force = setTimeout(() => terminate("SIGKILL"), SHUTDOWN_MS * 2);
  };
  // Only the first *new* input may count. No match, cancellation after the
  // write, or a lost response must never be treated as safe to retransmit.
  let checkpoint: Awaited<ReturnType<typeof readPage>> | undefined;
  let reading: Promise<void> | undefined;
  function confirm() {
    if (first || !invoked) return Promise.resolve();
    if (reading) return reading;
    reading = (async () => {
      try {
        const page = await readPage(input.dialect, path, checkpoint!);
        const next = page.observations.find((v) => v.kind === "input");
        if (page.reset || page.gaps || (next && next.text !== query)) {
          emitUncertain("Native record changed during delivery");
          stop("Native input changed during delivery");
          settle({ ok: false, uncertain: true, error: "Native record changed during delivery" });
          return;
        }
        if (next) {
          deliveryConfirmed = true;
          emitProgress({ kind: "delivery_confirmed" });
          settle({ ok: true, proof: "submitted", nativeMessageId: next.nativeEventId, running: !closed });
        }
      } catch {
        /* A partially written or temporarily unavailable record carries no proof. */
      }
    })().finally(() => {
      reading = undefined;
      if (!first && !closed) scan = setTimeout(confirm, CHECK_MS);
    });
    return reading;
  }

  const loaded = async () => {
    // Anchor the previous file, not just its length. A replaced transcript
    // with a plausible suffix is not evidence of this submission.
    checkpoint = await readPage(input.dialect, path, { cursor: before.size });
    if (checkpoint.reset || checkpoint.cursor !== before.size)
      return stop("Native record changed during load", "attached");
    if (!(await input.checkTarget())) return stop("Native session changed before delivery", "identity_changed");
    if (phase !== "checking") return;
    const current = statSync(path);
    if (
      before.ino !== current.ino ||
      before.dev !== current.dev ||
      before.size !== current.size ||
      before.mtimeMs !== current.mtimeMs
    )
      return stop("Another writer changed the native record", "attached");
    if (!input.allowed()) return stop("Permissions changed before delivery", "permission_changed");
    if (!input.tools().length) return stop("Antigravity did not connect this turn to Keelbay", "native_unavailable");
    phase = "prompt";
    invoked = true;
    emitProgress({ kind: "stage", stage: "waiting_host" });
    send({ id: 3, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: query }] } });
    void confirm();
  };

  // Grant one exact Keelbay request. A title rendered by the model is
  // not authority. Unknown methods, persistent grants and other tools fail
  // closed. The daemon verifies the real action again with the turn token.
  function permission(frame: Frame) {
    const p = frame.params,
      tool = p?.toolCall;
    const previous = calls.get(tool?.toolCallId);
    calls.delete(tool?.toolCallId);
    const raw = tool?.rawInput;
    const option = Array.isArray(p?.options) ? p.options.find((x: Frame) => x?.kind === "allow_once") : undefined;
    const ok =
      phase === "prompt" &&
      p?.sessionId === sessionId &&
      previous &&
      isDeepStrictEqual(previous, raw) &&
      raw?.ServerName === "keelbay" &&
      typeof raw.ToolName === "string" &&
      input.tools().includes(raw.ToolName) &&
      typeof option?.optionId === "string";
    send({
      id: frame.id,
      result: { outcome: ok ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } },
    });
    if (!ok && invoked) stop("Antigravity requested a tool outside this turn's permissions");
  }
  function beginPrompt() {
    phase = "checking";
    void loaded().catch(() => stop("Cannot verify the native session", "identity_changed"));
  }

  function emitAcpUpdate(u: Frame | undefined) {
    if (!u || typeof u !== "object") return;
    // Public whitelist only: strictly reject agent_thought_chunk, raw arguments, and unknown private frames.
    if (u.sessionUpdate === "agent_message_chunk") {
      const text =
        u.content?.type === "text" && typeof u.content.text === "string"
          ? u.content.text
          : typeof u.text === "string"
            ? u.text
            : "";
      if (text) emitProgress({ kind: "text_delta", text });
      return;
    }
    if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
      // Only project structured tool identity (`rawInput.ToolName`) or standard operation `kind`.
      // Never project free-text `u.title` (which may embed file paths or raw arguments),
      // and never synthesize `"tool"` on status-only updates so the hub preserves existing identity.
      const structuredName = sanitizeToolName(u.rawInput?.ToolName) ?? sanitizeToolName(u.kind);
      const id =
        typeof u.toolCallId === "string" && u.toolCallId.trim()
          ? u.toolCallId.trim()
          : (structuredName ?? "tool");
      const status =
        u.sessionUpdate === "tool_call" && u.status === undefined
          ? "running"
          : normalizeToolStatus(u.status);
      emitProgress({
        kind: "tool",
        tool: { id, ...(structuredName ? { name: structuredName } : {}), status },
      });
      return;
    }
    if (u.sessionUpdate === "plan" && Array.isArray(u.entries)) {
      const items = u.entries
        .slice(0, MAX_PLAN_ITEMS)
        .map((entry: any, idx: number) => ({
          id: typeof entry?.id === "string" && entry.id ? entry.id : `plan_${idx}`,
          title: sanitizePlanTitle(entry?.content ?? entry?.title),
          ...(typeof entry?.status === "string" ? { status: sanitizePlanTitle(entry.status).slice(0, 32) } : {}),
        }))
        .filter((item: { title: string }) => item.title.length > 0);
      if (items.length) emitProgress({ kind: "host_plan", items, ephemeral: true });
    }
  }

  function receive(frame: Frame) {
    if (phase === "closing" || frame.jsonrpc !== "2.0") return;
    if (frame.method) {
      if (frame.id !== undefined) {
        if (frame.method === "session/request_permission") permission(frame);
        else send({ id: frame.id, error: { code: -32601, message: "Unsupported method" } });
      } else if (
        phase === "prompt" &&
        invoked &&
        !closed &&
        !finished &&
        frame.method === "session/update" &&
        frame.params?.sessionId === sessionId
      ) {
        const u = frame.params.update;
        if (
          u?.sessionUpdate === "tool_call" &&
          typeof u.toolCallId === "string" &&
          u.rawInput?.ServerName === "keelbay"
        )
          calls.set(u.toolCallId, u.rawInput);
        if (deliveryConfirmed ? input.tools().length > 0 : input.allowed()) emitAcpUpdate(u);
      }
      return;
    }
    // A late response for session/load, or arbitrary text replayed by the
    // host, cannot diagnose the current prompt. Only the outstanding RPC can.
    const request = ({ initialize: 1, load: 2, select: 4, checking: undefined, prompt: 3 })[phase];
    if (!request || frame.id !== request) return;
    if (frame.error) {
      if (frame.result !== undefined) return stop("Invalid Antigravity response");
      const auth = frame.error.code === -32000;
      if (request === 3) {
        finished = true;
        if (auth) reason = "authentication_required";
      }
      return stop(auth ? "Antigravity needs sign-in" : "Antigravity could not " + phase + " this session");
    }
    if (phase === "initialize" && frame.id === 1) {
      if (frame.result?.protocolVersion !== 1 || !frame.result.agentCapabilities?.loadSession)
        return stop("This CLI cannot resume an isolated ACP session");
      phase = "load";
      send({
        id: 2,
        method: "session/load",
        params: { sessionId, cwd: directory.cwd, mcpServers: [{ name: "keelbay", ...input.mcp, env: [] }] },
      });
    } else if (phase === "load" && frame.id === 2) {
      if (frame.result?.sessionId !== sessionId)
        return stop("Antigravity loaded a different session", "identity_changed");
      // The model selected on another connection may be lost on load.
      // Only an explicit adapter choice may override the host default.
      if (input.model !== undefined) {
        const choices = frame.result.models?.availableModels;
        if (!input.model || !Array.isArray(choices) || !choices.some(m => m?.modelId === input.model))
          return stop("Requested model is unavailable for this session");
        if (!input.allowed()) return stop("Permissions changed before model selection", "permission_changed");
        phase = "select";
        send({ id: 4, method: "session/set_model", params: { sessionId, modelId: input.model } });
        return;
      }
      beginPrompt();
    } else if (phase === "select" && frame.id === 4) {
      if (!frame.result || typeof frame.result !== "object" || Array.isArray(frame.result))
        return stop("Requested model could not be selected");
      beginPrompt();
    } else if (phase === "prompt" && frame.id === 3) {
      finished = true;
      const value = frame.result?.stopReason;
      if (value === "max_tokens" || value === "max_turn_requests" || value === "refusal" || value === "cancelled")
        reason = value;
      stop(value === "end_turn" ? undefined : "Antigravity did not finish the turn");
    }
  }

  timer = setTimeout(() => stop("Antigravity did not confirm the input in time"), input.timeout);
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let pendingBytes = 0;
  let stdoutFlushed = false;
  const isClosing = () => phase === "closing";
  const parseLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line || isClosing()) return;
    try {
      receive(JSON.parse(line));
    } catch {
      stop("Invalid Antigravity response");
    }
  };
  const consumeDecoded = (piece: string) => {
    if (!piece || isClosing()) return;
    let offset = 0;
    while (offset < piece.length && !isClosing()) {
      const nl = piece.indexOf("\n", offset);
      if (nl < 0) {
        const tail = piece.slice(offset);
        pendingBytes += Buffer.byteLength(tail, "utf8");
        if (pendingBytes > MAX_FRAME) {
          pending = "";
          pendingBytes = 0;
          stop("Antigravity response is too large");
          return;
        }
        pending += tail;
        return;
      }
      const segment = piece.slice(offset, nl);
      if (pendingBytes + Buffer.byteLength(segment, "utf8") > MAX_FRAME) {
        pending = "";
        pendingBytes = 0;
        stop("Antigravity response is too large");
        return;
      }
      const line = pending + segment;
      pending = "";
      pendingBytes = 0;
      offset = nl + 1;
      parseLine(line);
    }
  };
  const flushStdout = () => {
    if (stdoutFlushed) return;
    stdoutFlushed = true;
    consumeDecoded(decoder.end());
    if (pending.trim() && phase !== "closing") {
      const tail = pending;
      pending = "";
      pendingBytes = 0;
      parseLine(tail);
    }
  };
  child.stdout!.on("data", (chunk: Buffer | string) => {
    if (phase === "closing") return;
    consumeDecoded(typeof chunk === "string" ? chunk : decoder.write(chunk));
  });
  child.stdout!.on("end", flushStdout);
  const stderr = stderrTail(child.stderr!);
  child.stdin!.on("error", () => stop("Antigravity disconnected"));
  child.once("error", () => stop("Cannot start Antigravity"));
  child.once("close", async (code, signal) => {
    flushStdout();
    closed = true;
    clearTimeout(kill);
    clearTimeout(force);
    clearTimeout(timer);
    clearTimeout(scan);
    if (!finished || code !== 0) error ??= acpFailure(stderr(), code, signal);
    if (invoked && !first) {
      await reading;
      await confirm();
      if (!first) {
        emitUncertain(error ?? "Waiting for Antigravity input evidence");
        settle({ ok: false, uncertain: true, error: error ?? "Waiting for Antigravity input evidence" });
      }
    }
    if (!first) settle(denied("native_unavailable", error ?? "Antigravity could not start"));
    resolveEnd({ invoked, error, reason });
  });
  try {
    send({
      id: 1,
      method: "initialize",
      params: { protocolVersion: 1, clientInfo: { name: "Keelbay", version: "1.0" }, clientCapabilities: {} },
    });
  } catch {
    stop("Cannot start Antigravity");
  }
  return { child, started, ended, interrupt: () => stop("Antigravity interrupted", "cancelled") };
}
