import type { AcceptanceRef } from "@keelbay/core";
import type { Snapshot } from "./api.js";

export type SnapshotUpdate = Snapshot & {
  base?: Snapshot["cursor"];
  eventFloor?: number;
  artifactBase?: { revision: number; count: number };
};

export type SnapshotFocus = {
  open?: AcceptanceRef;
  followWork?: string;
  inspectMessage?: string;
  watchResults?: { projectId?: string; items: { workId: string; releaseId?: string }[] };
};

export function windowRequest(snapshot: Snapshot, earlier?: string, focus: SnapshotFocus = {}) {
  const { open, followWork, inspectMessage } = focus;
  const windows = Object.entries(snapshot.history).flatMap(([id, h]) =>
    h.fromSeq === undefined
      ? []
      : [
          {
            id,
            fromSeq: h.fromSeq,
            ...(h.expanded ? { expanded: true } : {}),
          },
        ],
  );
  const watch = new Map<string, AcceptanceRef>();
  // Kept messages are absent from a delta. Revalidate each linked Work
  // once, even if its original dispatch and several receipts are visible.
  const dispatches = new Map<string, string>();
  for (const m of snapshot.messages)
    if (m.dispatch?.module === "work") dispatches.set(m.traceId, m.id);
  if (open) watch.set(open.id, open);
  for (const { acceptanceRef } of snapshot.messages) if (acceptanceRef) watch.set(acceptanceRef.id, acceptanceRef);
  return {
    cursor: snapshot.cursor, windows, earlier, inspectMessage, followWork, watchResults: focus.watchResults,
    artifactRevision: snapshot.artifactCursor?.revision,
    ...(dispatches.size ? { watchDispatches: [...dispatches.values()] } : {}),
    ...(watch.size ? { watch: [...watch.values()] } : {}),
  };
}

/** Keep only confirmed ranges, removing all associated evidence when a
 * message changes or leaves the view. Never apply a delta to a different base. */
export function mergeWindow(previous: Snapshot | undefined, update: SnapshotUpdate): Snapshot | undefined {
  const { base, eventFloor, artifactBase, ...view } = update;
  if (!base) return artifactBase ? undefined : view;
  if (
    !previous ||
    previous.cursor.instance !== base.instance ||
    previous.cursor.revision !== base.revision ||
    previous.lastEventSeq !== base.event ||
    view.cursor.instance !== base.instance ||
    base.revision > view.cursor.revision ||
    base.event > view.lastEventSeq
  )
    return;
  if (artifactBase) {
    const before = previous.artifactCursor, after = view.artifactCursor;
    if (!before || !after || before.revision !== artifactBase.revision ||
        before.count !== previous.artifacts.length || before.revision > after.revision ||
        artifactBase.count !== view.artifacts.length) return;
    if (view.artifacts.length) {
      const changed = new Map(view.artifacts.map(file => [file.id, file]));
      if (changed.size !== view.artifacts.length) return;
      const files = new Map(previous.artifacts.map(file => [file.id, file]));
      for (const [id, file] of changed) files.set(id, file);
      view.artifacts = [...files.values()];
    } else view.artifacts = previous.artifacts;
    if (view.artifacts.length !== after.count) return;
  }
  const replaced = new Set(view.messages.map((m) => m.id));
  const inRange = (m: Snapshot["messages"][number]) => {
    const h = view.history[m.conversationId];
    return h?.fromSeq !== undefined && h.throughSeq !== undefined && m.seq >= h.fromSeq && m.seq <= h.throughSeq;
  };
  const messages = previous.messages.filter((m) => !replaced.has(m.id) && inRange(m));
  const keep = new Set(messages.map((m) => m.id));
  messages.push(...view.messages);
  const positions = new Map<string, Set<number>>();
  for (const m of messages) {
    if (!inRange(m)) continue;
    let seen = positions.get(m.conversationId);
    if (!seen) positions.set(m.conversationId, (seen = new Set()));
    if (seen.has(m.seq)) return;
    seen.add(m.seq);
  }
  for (const [id, h] of Object.entries(view.history))
    if (h.fromSeq !== undefined && h.throughSeq !== undefined && positions.get(id)?.size !== h.throughSeq - h.fromSeq + 1)
      return;
  messages.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.seq - b.seq);
  const deliveries = previous.deliveries.filter((d) => keep.has(d.messageId));
  const deliveryIds = new Set(deliveries.map((d) => d.id));
  const contexts = { ...view.contexts };
  for (const id of deliveryIds) if (previous.contexts[id]) contexts[id] = previous.contexts[id]!;
  const receipts = previous.receipts.filter((r) => deliveryIds.has(r.deliveryId));
  const events = previous.events.filter((e) => e.seq >= (eventFloor ?? 0));
  events.push(...view.events);
  // Replacing an old receipt must not move its delivery to the end of
  // the queue. Preserve the same order as a fresh server projection.
  deliveries.push(...view.deliveries);
  receipts.push(...view.receipts);
  if (keep.size && view.deliveries.length) {
    const position = new Map(messages.map((m, i) => [m.id, i]));
    deliveries.sort((a, b) => position.get(a.messageId)! - position.get(b.messageId)!);
    const order = new Map(deliveries.map((d, i) => [d.id, i]));
    receipts.sort((a, b) => order.get(a.deliveryId)! - order.get(b.deliveryId)!);
  }
  return { ...view, messages, deliveries, receipts, contexts, events };
}
