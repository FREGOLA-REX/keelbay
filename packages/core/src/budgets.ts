/** Shared by the room policy, collaboration.md and the owner editor. */
export const BUDGETS = {
  maxAutoRounds: { path: "budget.max_auto_rounds", min: 1, max: 100, initial: 4 },
  agentMessagesPerMinute: { path: "budget.agent_messages_per_minute", min: 1, max: 1000, initial: 12 },
  maxConcurrent: { path: "wake.max_concurrent", min: 1, max: 20, initial: 2 },
  maxWakeupsPerTrace: { path: "budget.max_wakeups_per_trace", min: 1, max: 1000, initial: 20 },
  batchWindowMs: { path: "wake.batch_window_ms", min: 0, max: 60_000, initial: 750 },
  maxContextBytes: { path: "budget.max_context_bytes", min: 1024, max: 1_048_576, initial: 32768 },
} as const;

export type TunableBudget = keyof typeof BUDGETS;
export type RoomBudgets = Record<TunableBudget, number>;
// These limits follow fixed positions within a trace. Elapsed time
// can release a rate limit, but never one of these holds.
const traceLimits = {
  round_budget: "maxAutoRounds",
  wakeup_budget: "maxWakeupsPerTrace",
} as const satisfies Record<string, TunableBudget>;
export type TraceLimit = keyof typeof traceLimits;
export function isTraceLimit(reason?: string): reason is TraceLimit {
  return !!reason && Object.hasOwn(traceLimits, reason);
}
export function raisedTraceLimits(previous: RoomBudgets, next: RoomBudgets) {
  return Object.keys(traceLimits).filter(isTraceLimit).filter(reason => next[traceLimits[reason]] > previous[traceLimits[reason]]);
}

export const TUNABLE_BUDGETS: readonly TunableBudget[] = Object.keys(BUDGETS) as TunableBudget[];
export const DEFAULT_BUDGETS = Object.freeze(
  Object.fromEntries(TUNABLE_BUDGETS.map(key => [key, BUDGETS[key].initial])) as RoomBudgets,
);

export function inRange(value: unknown, { min, max }: { min: number; max: number }): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

export function validateBudgets(input: Partial<Record<TunableBudget, unknown>>): Partial<RoomBudgets> {
  const out: Partial<RoomBudgets> = {};
  for (const key of TUNABLE_BUDGETS) {
    const value = input[key];
    if (value === undefined) continue;
    const range = BUDGETS[key];
    if (!inRange(value, range)) throw new Error(`${key} must be an integer ${range.min}-${range.max}`);
    out[key] = value;
  }
  return out;
}
