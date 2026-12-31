import type { Delivery, Session, HoldReason, SubmissionChannel } from "./types.js";
import type { Readiness } from "./adapter.js";

export type Decision =
  | { kind: "allow" }
  | { kind: "hold"; reason: HoldReason; resumeTrigger: string; detail?: string }
  | { kind: "deny"; reason: HoldReason };

export type Admission =
  | Exclude<Decision, { kind: "allow" }>
  | { kind: "allow"; sessionId: string; epoch: number; revision: number; channel: SubmissionChannel | "memory" };

export type CapabilityFacts = {
  module: boolean;
  supported: boolean;
  authorized: boolean;
  invalid?: string;
  waiting?: { reason: string; resumeTrigger: string; detail?: string };
};

/** Combine facts in one order on every entry path. A transient constraint
 * cannot revive a denied operation. Call again at each effect boundary. */
export function decide(f: CapabilityFacts): Decision {
  if (!f.module) return { kind: "deny", reason: "module_unavailable" };
  if (!f.supported) return { kind: "deny", reason: "unsupported_adapter" };
  if (!f.authorized) return { kind: "deny", reason: "permission_changed" };
  if (f.invalid) return { kind: "deny", reason: f.invalid };
  if (f.waiting) return { kind: "hold", ...f.waiting };
  return { kind: "allow" };
}

type Facts = {
  session: Session;
  delivery: Delivery;
  channel?: SubmissionChannel | "memory";
  authorized: boolean;
  member: boolean;
  paused: boolean;
  writable: boolean;
  ready: Readiness;
  resource?: HoldReason;
  frozenMatches: boolean;
};

/** No decision survives an await. Each caller must supply the current facts. */
export function admitSubmission(f: Facts): Admission {
  const { session, delivery, channel } = f;
  const invalid =
    session.archivedAt || !session.communicationEnabled
      ? "disabled"
      : !f.member
        ? "left_room"
        : !f.writable
          ? "readonly"
          : (delivery.bindingEpoch ?? 1) !== (session.bindingEpoch ?? 1)
            ? "identity_changed"
            : !f.frozenMatches
              ? "submission_changed"
              : undefined;
  const waiting = f.paused
    ? { reason: "room_paused", resumeTrigger: "room_resume" }
    : f.resource
      ? { reason: f.resource, resumeTrigger: "resource_available" }
      : !f.ready.ready
        ? { reason: f.ready.reason, detail: f.ready.detail, resumeTrigger: "host_ready" }
        : undefined;
  const result = decide({ module: true, supported: !!channel, authorized: f.authorized, invalid, waiting });
  if (result.kind !== "allow") return result;
  return {
    kind: "allow",
    epoch: session.bindingEpoch ?? 1,
    sessionId: session.id,
    revision: delivery.messageRevision,
    channel: channel!,
  };
}
