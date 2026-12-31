import { hasNativeText, nativeKey } from "@keelbay/core/node";
import { z } from "zod";
import { fingerprint } from "../catalog.js";
import { requireThat } from "../host.js";
import type { Source } from "./asset-contract.js";
import type { Work } from "../model.js";
import type { Registry } from "./registry.js";

// Offsets are computed by the authoritative reader. Never infer an
// attribution from normalized text, a near match or another version.
const evidence = z.strictObject({
  source: z.string().length(64),
  quote: z.string().min(1).max(1024).refine(s => !!s.trim()),
});
export type Span = { source: string; hash: string; start: number; end: number };

export function verifyQuote(original: string, source: string, result: string): Span {
  const answer = evidence.parse(JSON.parse(result));
  const offset = original.indexOf(answer.quote);
  requireThat(answer.source === source && offset >= 0 && original.indexOf(answer.quote, offset + 1) < 0,
    "invalid_quote", 422);
  const start = Buffer.byteLength(original.slice(0, offset));
  const end = start + Buffer.byteLength(answer.quote);
  requireThat(Buffer.from(original).subarray(start, end).toString() === answer.quote, "invalid_quote_bytes", 422);
  return { source, hash: fingerprint(original), start, end };
}

export function originalUser(registry: Registry, source: Source) {
  if (source.record.kind === "native") {
    const session = registry.host.bus.sessions.get(source.source);
    if (
      !session ||
      session.archivedAt ||
      !session.communicationEnabled ||
      session.provider === "reader" ||
      source.record.role !== "input" ||
      source.record.sourceClipped ||
      source.parents.length
    ) {
      return false;
    }
    const events = registry.host.bus.nativeEvents;
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]!;
      if (e.sessionId !== source.source || (e.bindingEpoch ?? 1) !== source.epoch || !hasNativeText(e)) continue;
      if (nativeKey(e.nativeEventId, e.kind, e.nativeTime, e.text) === source.record.key) {
        if (e.correlatedDeliveryId || e.correlatedMessageId || e.correlation === "exact") return false;
        break;
      }
    }
    return true;
  }
  if (source.record.key.startsWith("worknote:")) {
    if (source.record.role !== "input" || source.record.sourceClipped || source.parents.length) return false;
    const [, kind, workId, itemId] = source.record.key.split(":");
    if (!workId || !itemId) return false;
    const w = registry.host.store.records<Work>("work").get(workId);
    if (!w || w.roomId !== source.source || w.control === "cancelled") return false;
    if (kind === "accept") {
      return registry.host
        .acceptanceHistory(workId)
        .some((a) => a.id === itemId && a.actor === "user" && a.status === "active" && !!a.note.trim());
    }
    if (kind === "redo") {
      const att = w.attempts.find((a) => a.id === itemId && !!a.redo?.reason?.trim());
      return !!(
        att?.redo &&
        w.log.some(
          (l) =>
            l.actor === "user" &&
            (l.action === "dispatch" || l.action === "reassign") &&
            l.reason === att.redo!.reason,
        )
      );
    }
    return false;
  }
  const message = source.record.messageId && registry.host.sourceMessage(source.record.messageId);
  return !!(message && message.source === "user" && message.senderId === "user" && !message.derivedFrom?.length &&
    !message.dispatch && !message.acceptanceRef && !source.parents.length && source.record.role === "input");
}

// Record only a normalized digest in invocation receipts. Failed and
// interrupted calls can also have disclosed an input to the provider.
export const normalizedMaterial = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s/g, "");
export const materialHash = (s: string) => fingerprint(normalizedMaterial(s));
