/** Transient, non-authoritative turn progress types shared between adapters and daemon. */

export type TurnProgressStage =
  | "waiting_host"
  | "running_silent"
  | "streaming"
  | "tool_running";

export type TurnProgressTool = {
  id: string;
  name: string;
  status: "running" | "completed" | "failed";
  startedAt?: number;
  durationMs?: number;
};

/** Tool status/identity delta emitted by adapters; `name` is omitted on status-only or unstructured updates. */
export type TurnProgressToolUpdate = {
  id: string;
  name?: string;
  status: "running" | "completed" | "failed";
  startedAt?: number;
  durationMs?: number;
};

export type TurnProgressPlanItem = {
  id: string;
  title: string;
  status?: string;
};

export type TurnProgressDelta =
  | { kind: "stage"; stage: TurnProgressStage; detail?: string }
  | { kind: "text_delta"; text: string; itemId?: string; isFinalItemText?: boolean }
  | { kind: "tool"; tool: TurnProgressToolUpdate }
  | { kind: "host_plan"; items: TurnProgressPlanItem[]; ephemeral: true }
  | { kind: "delivery_confirmed" }
  | { kind: "uncertain_delivery"; error?: string };

export type TurnProgressAdapterEvent = {
  sessionId: string;
  conversationId?: string;
  messageId?: string;
  turnRunId: string;
  attemptId: string;
  bindingEpoch: number;
  membershipEpoch?: number;
  deliveryConfirmed: boolean;
  delta: TurnProgressDelta;
  at: number;
};

export const MAX_STDOUT_LINE_BYTES = 16 * 1024 * 1024;
export const MAX_TOOL_NAME_CHARS = 64;
export const MAX_PLAN_TITLE_CHARS = 120;
export const MAX_PLAN_ITEMS = 16;

/** Sanitize a structured host tool name or operation kind; returns undefined when absent/empty. */
export function sanitizeToolName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .replace(/[\r\n\t\0-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TOOL_NAME_CHARS)
    .trim();
  return cleaned || undefined;
}

/** Sanitize a single ephemeral host-plan entry title (no raw multiline/control payloads). */
export function sanitizePlanTitle(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\r\n\t\0-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_PLAN_TITLE_CHARS);
}

/** Normalize host-reported tool status into a bounded enum. */
export function normalizeToolStatus(raw: unknown): TurnProgressTool["status"] {
  if (typeof raw !== "string") return "running";
  const value = raw.toLowerCase();
  if (value === "completed" || value === "done" || value === "succeeded" || value === "success") return "completed";
  if (value === "failed" || value === "error" || value === "cancelled" || value === "canceled") return "failed";
  return "running";
}
