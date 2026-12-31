import { z } from "zod";
import { id, requireThat, type Host } from "./host.js";
import { fingerprint } from "./catalog.js";
import type { Context } from "./context.js";
import type { Registry } from "./learning/registry.js";
import type { WorkService } from "./work.js";

type Contact = {
  actor: string;
  epoch: number;
  current: boolean;
  excerpts: number;
  reads: number;
  openedRecords?: number;
  supplies: number;
  checks: number;
  lastCheckedAt?: string | null;
  lastReadAt?: string;
  lastExcerptAt?: string;
  lastSuppliedAt?: string | null;
  lastIndirectAt?: string | null;
};

const query = z.strictObject({
  type: z.enum(["grant", "version", "release"]),
  id,
  limit: z.int().min(1).max(50).default(20),
  cursor: id.optional(),
});

// Build this projection only for an explicit owner request. Never open
// originals, supply resources, run background work or change access.
export function registerAccessHistory(host: Host, context: Context) {
  host.tool(
    "keelbay_access_history",
    "Inspect known recipients and downstream references. For handoffs, reads counts nonempty pages and openedRecords counts distinct originals with at least one such page. Neither establishes full coverage or use.",
    query,
    true,
    (_, i) => {
      const learning = host.service<Registry>("learning"),
        work = host.service<WorkService>("work");
      const { type, id } = i;
      const root = type === "grant" ? "grant:" + id : id;
      if (type === "version") requireThat(learning?.version(id), "unavailable", 404);
      if (type === "release") requireThat(work, "module_unavailable");
      const handoff = type === "grant" ? context.handoffReceipts(id) : undefined;
      const descendants = type === "release" ? [] : (learning?.impact(root) ?? host.store.provenance.descendants(root));
      const references = new Set([root, ...descendants]);
      const rows = new Map<string, Contact>();
      const add = (x: Partial<Contact> & Pick<Contact, "actor" | "epoch">) => {
        const key = JSON.stringify([x.actor, x.epoch]);
        const session = host.bus.sessions.get(x.actor);
        const current = !!session && !session.archivedAt && (session.bindingEpoch ?? 1) === x.epoch;
        const row = rows.get(key) ?? {
          supplies: 0,
          checks: 0,
          reads: 0,
          excerpts: 0,
          current,
          actor: x.actor,
          epoch: x.epoch,
        };
        rows.set(key, { ...row, ...x });
      };
      if (handoff) add(handoff);
      if (type === "release") for (const receipt of host.store.reads.release(id)) add(receipt);
      for (const receipt of host.store.provenance.contacts(references)) add(receipt);
      const latest = (r: Contact) =>
        [r.lastReadAt, r.lastCheckedAt, r.lastSuppliedAt, r.lastIndirectAt, r.lastExcerptAt]
          .filter(Boolean)
          .sort()
          .at(-1)!;
      const contacts = [...rows.values()].sort(
        (a, b) => latest(b).localeCompare(latest(a)) || a.actor.localeCompare(b.actor) || b.epoch - a.epoch,
      );
      const linked = work?.accessDependencies(references, type === "release" ? id : undefined);
      const workCount = linked?.length ?? null;
      const length = contacts.length + (workCount ?? 0);
      const dependentVersions =
        type === "release" ? 0 : learning ? descendants.filter((key) => !!learning.version(key)).length : null;
      const stamp = fingerprint([type, id, contacts, linked, dependentVersions]);
      const offset = Number(i.cursor?.split(".")[1] ?? 0);
      if (i.cursor)
        requireThat(
          i.cursor === stamp + "." + offset && Number.isSafeInteger(offset) && offset > 0 && offset < length,
          "stale_cursor",
        );
      const recipients = contacts.slice(offset, offset + i.limit);
      const start = Math.max(0, offset - contacts.length);
      const works =
        linked?.slice(start, start + i.limit - recipients.length).map((row) => ({
          ...row,
          state: work!.ownerProgress(row.workId)?.state,
        })) ?? [];
      return {
        workCount,
        dependentVersions,
        total: contacts.length,
        recipients,
        works,
        nextCursor: offset + i.limit < length ? stamp + "." + (offset + i.limit) : null,
      };
    },
    (actor) => actor === "user",
  );
}
