import type { Delivery, Message, RoomPolicy } from "../types.js";
import type { MessageLog } from "./message-log.js";

const MINUTE = 60_000;

export type BudgetUsage = {
  agentMessages: number;
  traceWakeups: number;
  /** Members running a turn or holding a reservation during input submission. */
  occupiedSeats: number;
  /** First expiry in the current window, for refreshing an idle owner view. */
  nextExpiry?: string;
  /** Earliest time the current excess clears if there are no more messages. */
  reopensAt?: string;
};

/** Enforce (now - 60s, now]. Accepted messages count even while their recipients wait.
 * In T1 include the new message exactly once, before writing it to the log. */
export function rateWindow(log: MessageLog, policy: RoomPolicy, now: string, accepting = false) {
  const times = log.times(policy.conversationId, Date.parse(now) - MINUTE);
  const expiry = (index: number) => {
    const time = times[index];
    return time === undefined ? undefined : new Date(time + MINUTE).toISOString();
  };
  return {
    agentMessages: times.length + Number(accepting),
    nextExpiry: expiry(times.length - 1),
    // With limit 1 and three messages, the second newest must expire.
    reopensAt: expiry(policy.agentMessagesPerMinute - Number(accepting)),
  };
}

/** A later wake cannot consume an earlier recipient's position in the queue.
 * User messages reset rounds only. Never rely on the bounded recent-trace list
 * or a client's history page to enforce either limit. */
export type DeliveryLookup = { get(messageId: string): readonly Delivery[] | undefined };

export function traceUsage(
  log: MessageLog,
  deliveries: DeliveryLookup,
  room: string,
  traceId: string,
  target?: Delivery,
) {
  let wakeups = 0, rounds = 0;
  for (const m of log.activity(room, traceId)) {
    if (m.source === "user") {
      rounds = 0;
      continue;
    }
    const recipients = deliveries.get(m.id);
    if (!recipients?.length || m.manualWake) continue;
    rounds++;
    if (m.id === target?.messageId) {
      const index = recipients.findIndex(d => d.id === target.id);
      if (index === -1) throw Error("missing_delivery_position");
      return { rounds, wakeups: wakeups + index + 1 };
    }
    wakeups += recipients.length;
  }
  if (target) throw Error("missing_delivery_position");
  return { rounds, wakeups };
}

export function deliveryBudget(
  log: MessageLog,
  deliveries: DeliveryLookup,
  policy: RoomPolicy,
  message: Message,
  delivery: Delivery,
  now: string,
) {
  if (message.source === "user") return { roundBudgetExceeded: false, rateLimited: false };
  const { reopensAt } = rateWindow(log, policy, now);
  const position = message.manualWake ? { rounds: 0, wakeups: 0 }
    : traceUsage(log, deliveries, policy.conversationId, message.traceId, delivery);
  return {
    reopensAt,
    roundBudgetExceeded: position.rounds > policy.maxAutoRounds,
    rateLimited: Boolean(reopensAt),
    wakeupBudgetExceeded: position.wakeups > policy.maxWakeupsPerTrace,
  };
}
