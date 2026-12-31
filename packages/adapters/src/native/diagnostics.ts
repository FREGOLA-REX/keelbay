import type { Readable } from "node:stream";

const TAIL_CHARS = 4000;

/** Slice the trailing `maxChars` UTF-16 code units without starting on an orphaned low surrogate. */
export function sliceTailSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const sliced = text.slice(-maxChars);
  const first = sliced.charCodeAt(0);
  return first >= 0xdc00 && first <= 0xdfff ? sliced.slice(1) : sliced;
}

/** Drain during execution. Keep only a bounded UTF-8 tail in memory. */
export function stderrTail(stream: Readable) {
  let tail = "";
  stream.setEncoding("utf8").on("data", (part: string) => {
    tail = sliceTailSafe(tail + part, TAIL_CHARS);
  });
  return () => tail;
}

export function lastLine(text: string) {
  return text.trim().split("\n").filter((l) => l.trim() && !/^\s*at\s/.test(l)).pop()?.trim() ?? "";
}

// ACP peers may echo private tool arguments. Only known categories may
// leave the process. These are diagnostic hints, never delivery evidence.
export function acpFailure(tail: string, code: number | null, signal: NodeJS.Signals | null) {
  const status = signal ?? (code === null ? "disconnected" : `exit ${code}`);
  const hints: [RegExp, string][] = [
    [/ENOSPC|no space left/i, "disk full"],
    [/EACCES|permission denied/i, "access denied"],
    [/authentication required|unauthenticated|sign.in required/i, "check sign-in"],
    [/ETIMEDOUT|ECONNREFUSED|ENOTFOUND|ECONNRESET/i, "connection failed"],
    [/rate limit|quota exceeded/i, "usage limit"],
  ];
  const hint = hints.find(([pattern]) => pattern.test(tail))?.[1];
  return `Antigravity disconnected (${status})${hint ? " · " + hint : ""}`;
}
