import type { IncomingMessage, ServerResponse } from "node:http";
import { MAX_ARTIFACT_BYTES } from "./artifacts.js";

export type Body = Record<string, any>;
/** A non-JSON response body (file content). */
export class RawBody {
  constructor(
    readonly content: Buffer,
    readonly contentType: string,
    readonly filename: string,
    readonly options?: { disposition?: "inline" | "attachment"; headers?: Record<string, string> },
  ) {}
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Only this machine's pages may talk to the daemon. Without the Origin check any website open in
 * the browser could post (a text/plain body needs no preflight) and wake agents; without the Host
 * check, DNS rebinding gets around it. Callers outside a browser (MCP, CLI) send no Origin.
 */
export const LOCAL_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
export const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;

export function cors(res: ServerResponse) {
  const origin = res.req?.headers.origin;
  if (!origin || !LOCAL_ORIGIN.test(origin)) return;
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

export function send(res: ServerResponse, status: number, payload: unknown) {
  cors(res);
  const body = JSON.stringify(payload);
  // Note (W17-OBS-P3-01): Intentionally omit `Connection: close` on 413 here — in Node 24,
  // `ServerResponse.end()` immediately invokes `socket.destroySoon()` on `Connection: close`,
  // causing legitimate modest-overflow `fetch()` uploads (`server.test.ts`) to fail with
  // `EPIPE`/`ECONNRESET` before reading the 413 JSON body. Instead, `readJson()` enforces
  // bounded drain + hard socket teardown via `boundRejectedRequest()` (64 KiB cap / 500ms timeout).
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Shared files are untrusted: a sandbox CSP keeps HTML/SVG opened in a tab from running script on
 * this origin. PDFs are exempt because Chrome refuses to render them in a sandboxed document.
 */
export function sendRaw(res: ServerResponse, raw: RawBody) {
  cors(res);
  const disp = raw.options?.disposition ?? "inline";
  res.writeHead(200, {
    "Content-Type": /^text\/[^;]+$/.test(raw.contentType) ? `${raw.contentType}; charset=utf-8` : raw.contentType,
    "Content-Length": raw.content.byteLength,
    "Content-Disposition": `${disp}; filename*=UTF-8''${encodeURIComponent(raw.filename)}`,
    ...(raw.contentType === "application/pdf" ? {} : { "Content-Security-Policy": "sandbox" }),
    "X-Content-Type-Options": "nosniff",
    ...(raw.options?.headers ?? {}),
  });
  res.end(raw.content);
}

// Each upload contains one base64 artifact plus its JSON envelope. Use
// the same ceiling for every transport route, including chunked requests.
export const MAX_JSON_BYTES = 4 * Math.ceil(MAX_ARTIFACT_BYTES / 3) + 64 * 1024;

// W17-OBS-P3-01: Strict byte & time bounds when draining a rejected 413 request body so
// normal clients just over MAX_JSON_BYTES still receive clean 413 JSON without EPIPE while
// unbounded/slow oversized streams are forcefully terminated instead of draining forever.
const MAX_413_TAIL_DRAIN_BYTES = 64 * 1024;
const MAX_413_MODEST_OVERFLOW_BYTES = 1024 * 1024;
const MAX_413_DRAIN_MS = 500;

function boundRejectedRequest(req: IncomingMessage, maxDrainBytes: number): void {
  if (req.complete || req.destroyed) return;
  const sock = req.socket;
  let drained = 0;
  const cleanup = () => {
    clearTimeout(timer);
    req.off("data", onData);
    req.off("end", cleanup);
    sock?.off("close", cleanup);
  };
  const terminate = () => {
    cleanup();
    req.destroy();
    if (sock && !sock.destroyed) sock.destroy();
  };
  const onData = (chunk: Buffer | string) => {
    drained += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
    if (drained > maxDrainBytes) terminate();
  };
  const timer = setTimeout(terminate, MAX_413_DRAIN_MS);
  timer.unref();
  req.on("data", onData);
  req.once("end", cleanup);
  sock?.once("close", cleanup);
  req.resume();
}

export async function readJson(req: IncomingMessage): Promise<Body> {
  const reject = (maxDrainBytes: number): never => {
    boundRejectedRequest(req, maxDrainBytes);
    throw new HttpError(413, "request_too_large");
  };
  const contentLength = Number(req.headers["content-length"]);
  if (contentLength > MAX_JSON_BYTES) {
    const drainCap =
      contentLength <= MAX_JSON_BYTES + MAX_413_MODEST_OVERFLOW_BYTES
        ? contentLength
        : MAX_413_TAIL_DRAIN_BYTES;
    reject(drainCap);
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  // A normal for-await break destroys the request before we can send 413.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > MAX_JSON_BYTES) reject(MAX_413_TAIL_DRAIN_BYTES);
    chunks.push(chunk);
  }
  if (!bytes) return {};
  try {
    return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8")) as Body;
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
}
