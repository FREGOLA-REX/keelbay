import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { NativeUsage } from "@keelbay/core";
import { appServerCall } from "./app-server.js";

const run = promisify(execFile);
const TIMEOUT = 12_000;
const WEEK = 7 * 24 * 60;
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};

// Project only the known pool and measured window. Names, account IDs,
// free text, credentials and billing fields must not leave the adapter.
function window(minutes: unknown, remaining: unknown, reset: unknown, now: number) {
  if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > 366 * 1440 ||
      typeof remaining !== "number" || !Number.isFinite(remaining) || remaining < 0 || remaining > 100 ||
      typeof reset !== "number" || !Number.isSafeInteger(reset) || reset <= now || reset > now + minutes * 60_000 + 60_000)
    return;
  return { minutes, remainingPercent: remaining, resetsAt: reset };
}

export function codexUsage(response: unknown, checkedAt = Date.now()): NativeUsage | undefined {
  const limits = record(record(response).rateLimits);
  if (limits.limitId !== "codex") return;
  const windows = [];
  for (const source of [limits.primary, limits.secondary]) {
    if (source == null) continue;
    const { windowDurationMins, usedPercent, resetsAt } = record(source);
    if (typeof usedPercent !== "number" || typeof resetsAt !== "number") return;
    const entry = window(windowDurationMins, 100 - usedPercent, resetsAt * 1000, checkedAt);
    if (!entry) return;
    windows.push(entry);
  }
  if (windows.length) return { pool: "Codex", checkedAt, windows };
}

export function antigravityUsage(response: unknown, checkedAt = Date.now()): NativeUsage | undefined {
  const r = record(response), command = record(r.command);
  if (r.status !== "SUCCESS" || r.num_turns !== 0 || command.name !== "usage") return;
  const { groups } = record(command.data);
  if (!Array.isArray(groups)) return;
  const windows = [];
  for (const group of groups) {
    const { buckets } = record(group);
    if (!Array.isArray(buckets)) return;
    for (const row of buckets) {
      const b = record(row);
      if (b.id !== "gemini-weekly") continue;
      if (b.window !== "weekly" || typeof b.remaining_fraction !== "number" ||
          typeof b.reset_time !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(b.reset_time)) return;
      const entry = window(WEEK, b.remaining_fraction * 100, Date.parse(b.reset_time), checkedAt);
      if (!entry || windows.length || new Date(entry.resetsAt).toISOString() !== b.reset_time.slice(0, -1) + ".000Z") return;
      windows.push(entry);
    }
  }
  if (windows.length) return { pool: "Gemini", checkedAt, windows };
}

export async function readCodexUsage(binary: string) {
  return codexUsage(await appServerCall(binary, "account/rateLimits/read", {}, TIMEOUT));
}

export async function readAntigravityUsage(binary: string) {
  const { stdout } = await run(binary, ["usage", "--json"], {
    timeout: TIMEOUT, killSignal: "SIGKILL", maxBuffer: 256 * 1024,
  });
  return antigravityUsage(JSON.parse(stdout));
}
