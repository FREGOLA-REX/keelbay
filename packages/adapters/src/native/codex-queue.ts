import type { InjectResult, InvocationGuard, VerifyResult } from "@keelbay/core";
import { AppServerConnection } from "./app-server.js";

export type QueueRequest = {
  binary: string;
  cwd: string;
  threadId: string;
  submissionId: string;
  query: string;
};

type Entry = {
  id: string;
  clientUserMessageId: string;
  input: { type: string; text?: string }[];
};

const timeout = 10_000;
const pageLimit = 4;
const pageSize = 50;

function matches(entry: Entry | undefined, request: QueueRequest) {
  return (
    !!entry &&
    typeof entry.id === "string" &&
    !!entry.id &&
    entry.clientUserMessageId === request.submissionId &&
    Array.isArray(entry.input) &&
    entry.input.length === 1 &&
    entry.input[0]?.type === "text" &&
    entry.input[0].text === request.query
  );
}

async function connect(request: QueueRequest) {
  return AppServerConnection.open(request.binary, { cwd: request.cwd, timeoutMs: timeout });
}

/** Codex CLI and IDE share thread/queue. A clientUserMessageId is a correlation
 * key only: the native server accepts two adds with the same key. Never retry here. */
export const codexQueue = {
  async submit(request: QueueRequest, allowed: InvocationGuard): Promise<InjectResult> {
    const server = await connect(request).catch(() => undefined);
    if (!server)
      return { ok: false, rejectedBeforeStart: true, hold: "queue_unavailable", error: "Queue handshake failed" };
    try {
      if (!allowed())
        return { ok: false, rejectedBeforeStart: true, hold: "permission_changed", error: "Admission expired" };
      const { queuedSubmission: entry } = await server.request<{ queuedSubmission: Entry }>(
        "thread/queue/add",
        {
          threadId: request.threadId,
          clientUserMessageId: request.submissionId,
          input: [{ type: "text", text: request.query }],
        },
        timeout,
      );
      if (matches(entry, request)) return { ok: true, proof: "enqueued", nativeMessageId: entry.id };
    } catch {
      // The server can commit before the response (or our process) is lost.
    } finally {
      server.close();
    }
    return { ok: false, uncertain: true, error: "No matching queue receipt" };
  },

  async verify(request: QueueRequest): Promise<VerifyResult> {
    const server = await connect(request).catch(() => undefined);
    if (!server) return { status: "unknown" };
    try {
      let cursor: string | undefined;
      for (let i = 0; i < pageLimit; i++) {
        const page = await server.request<{ data: Entry[]; nextCursor?: string }>(
          "thread/queue/list",
          {
            threadId: request.threadId,
            limit: pageSize,
            cursor,
          },
          timeout,
        );
        const entry = page.data.find((row) => matches(row, request));
        if (entry) return { status: "present", proof: "enqueued", nativeMessageId: entry.id, submissionId: entry.clientUserMessageId };
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
    } catch {
      // A timeout, pagination gap or an already consumed entry cannot prove absence.
    } finally {
      server.close();
    }
    return { status: "unknown" };
  },
};
