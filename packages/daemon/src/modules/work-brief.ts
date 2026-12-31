import { type Host, requireThat, type TurnOrigin } from "./host.js";
import type { Attempt, Evidence, Work } from "./model.js";
import type { Delivery } from "@keelbay/core";

// The transport identifies the invocation. Neither a work ID mentioned in
// conversation nor a previous tool call can set or change this binding.
export function dispatchedWork(host: Host, actor: string, origin: TurnOrigin | undefined) {
  requireThat(origin && actor !== "user", "turn_source_unavailable", 403);
  const message = host.turnSource(actor, origin);
  const dispatch = message.dispatch;
  requireThat(dispatch?.module === "work" && message.traceId.startsWith("work_") &&
    (origin.assignment ? origin.assignment === dispatch.ref : dispatch.ref.startsWith("receipt_")),
    "turn_source_unavailable", 403);
  return message.traceId.slice("work_".length);
}

function original(item: Evidence) {
  const { artifactId, effectiveContextHash, manifest, ...body } = item;
  return { ...body, ...(manifest ? { manifest: { producer: manifest.producer, environment: manifest.environment } } : {}) };
}

// Presentation only. Keep every current item, check, judgment and argument.
// The full record, including superseded attempts, remains addressable by ID.
function briefSteps<T extends { attempt?: Attempt; delivery?: Delivery }>(steps: T[]) {
  return steps.map(({ attempt, delivery, ...step }) => ({
    ...step,
    ...(delivery ? { delivery: { state: delivery.state, reason: delivery.reason } } : {}),
    ...(attempt ? { attempt: briefAttempt(attempt) } : {}),
  }));
}

function briefAttempt(attempt: Attempt) {
  const { contractVersion, notifyOwner, inputs, items, ...facts } = attempt;
  return { ...facts, inputs: inputs.map(original), items: items?.map(original) };
}

export function currentRecord<T extends { steps: { attempt?: Attempt; delivery?: Delivery }[] } &
    Partial<Pick<Work, "attempts" | "history" | "log" | "generation" | "grantEpochs" | "ownerBinding" | "verifications">>>(view: T) {
  const { attempts, history, log, generation, grantEpochs, ownerBinding, verifications, steps, ...current } = view;
  return { ...current, guidance: briefGuidance, steps: briefSteps(steps) };
}

/** Compact agent work view for explicit `keelbay_work_get({ workId })`: omits unbounded
 * historical arrays (`attempts`, `history`, `log`) by default while preserving full current
 * step evidence, `delivery`, `manifest`, `artifactId`, and `verifications`. */
export function compactWorkView<T extends { steps: unknown[] } &
    Partial<Pick<Work, "attempts" | "history" | "log" | "generation" | "grantEpochs" | "ownerBinding">>>(view: T) {
  const { attempts, history, log, generation, grantEpochs, ownerBinding, ...current } = view;
  return current;
}

const briefGuidance =
  "Current dispatch view only. Pass includeHistory=true (with historyOffset/historyLimit) for superseded attempts. " +
  "Keep Keelbay IDs in tool arguments; name evidence by file or step, state verified facts, and end with a short status.";
