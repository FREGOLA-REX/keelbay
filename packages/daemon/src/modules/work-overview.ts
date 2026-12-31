import type { WorkGroup, WorkOverview, WorkSummary } from "@keelbay/core";
import { z } from "zod";
import type { Context } from "./context.js";
import { type Host, id, requireThat } from "./host.js";
import type { Work } from "./model.js";

const PAGE_SIZE = 6;
const anchors = z.strictObject({
  decisions: id, delivered: id, coordinator: id, ongoing: id, paused: id, blocked: id, affected: id, previous: id,
} satisfies Record<WorkGroup, typeof id>).partial();

function group(row: WorkSummary): WorkGroup {
  if (row.userDecision) return "decisions";
  if (row.state === "delivered") return "delivered";
  if (row.state === "completed" || row.state === "cancelled") return "previous";
  if (row.state === "awaiting_acceptance") return "coordinator";
  if (row.state === "paused") return "paused";
  // A prior revision's decision describes history, never the new assignment.
  if (row.state === "blocked" || row.state === "module_unavailable") {
    if (
      (row.lastAcceptanceRevision === row.revision &&
        (row.lastAcceptance === "suspended" || row.lastAcceptance === "invalidated")) ||
      (row.lastDeliveryRevision === row.revision && row.lastDeliveryStatus === "invalidated")
    )
      return "affected";
    return "blocked";
  }
  return "ongoing";
}

// One owner read, one classification per work. Counts include items off
// screen. Anchors are hints about reading position, never saved decisions.
export function registerWorkOverview(
  host: Host,
  records: ReadonlyMap<string, Work>,
  summarize: (work: Work) => WorkSummary,
) {
  host.tool(
    "keelbay_work_overview",
    "Show current work and decisions by workspace, project or room, without reading any result.",
    z.strictObject({ projectId: id.optional(), roomId: id.optional(), anchors: anchors.optional() }),
    true,
    (_, input) => {
      requireThat(!input.roomId || !input.projectId, "choose_one_scope", 422);
      const project = input.projectId && host.service<Context>("context")?.activeProject(input.projectId);
      requireThat(!input.projectId || project, "project_unavailable", 404);
      const rooms = project && new Set(project.sources);
      const groups = new Map<WorkGroup, WorkSummary[]>();
      for (const work of records.values()) {
        if ((input.roomId && work.roomId !== input.roomId) || (rooms && (!rooms.has(work.roomId) || (work.project && work.project.id !== input.projectId)))) continue;
        const row = summarize(work);
        const key = group(row);
        const entries = groups.get(key) ?? [];
        entries.push(row);
        groups.set(key, entries);
      }

      const overview: WorkOverview = {};
      for (const [key, entries] of groups) {
        entries.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || b.workId.localeCompare(a.workId));
        const anchor = input.anchors?.[key];
        // A moved or stale anchor returns to the newest visible entry in
        // this group. It cannot bring an item from another scope with it.
        const offset = anchor ? Math.max(0, entries.findIndex(row => row.workId === anchor)) : 0;
        const total = entries.length;
        const next = entries[offset + PAGE_SIZE]?.workId;
        overview[key] = {
          offset, total, entries: entries.slice(offset, offset + PAGE_SIZE),
          previous: offset ? entries[Math.max(0, offset - PAGE_SIZE)]!.workId : undefined,
          next,
          last: next ? entries[offset + Math.floor((total - offset - 1) / PAGE_SIZE) * PAGE_SIZE]!.workId : undefined,
        };
      }
      return overview;
    },
    actor => actor === "user",
  );
}
