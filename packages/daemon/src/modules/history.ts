import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { usesFileInbox, type Session } from "@keelbay/core";
import type { HistorySource } from "@keelbay/core/node";
import { id, requireThat, type Host } from "./host.js";
import { z } from "zod";

export const supportsHistoryIndex = (s: Session) => !usesFileInbox(s) && s.adapterId !== "paired-reader";

export const indexing = z.strictObject({
  source: id,
  action: z.enum(["start", "pause", "resume", "refresh", "remove"]),
  follow: z.boolean().optional(),
});

/** One bounded reader per source, total concurrency one. User commands can
 * pause a scan while file I/O is in flight. A newer job fences the old reader. */
export class HistoryJobs {
  private closed = false;
  private running = false;
  private readonly queue = new Set<string>();
  private readonly store;
  constructor(private readonly host: Host) {
    this.store = host.store.history;
  }
  close() {
    this.closed = true;
    this.queue.clear();
  }
  get(source: string) {
    const job = this.store.get(source);
    return job && this.current(job) ? job : undefined;
  }
  private current(job: HistorySource) {
    const s = this.host.bus.sessions.get(job.source);
    return !!s && !s.archivedAt && s.communicationEnabled && (s.bindingEpoch ?? 1) === job.epoch;
  }

  async change(input: z.output<typeof indexing>) {
    const { source, action } = input;
    const previous = this.store.get(source);
    if (action === "remove") {
      this.queue.delete(source);
      this.host.store.command(this.host.bus, (tx) => {
        this.store.remove(tx, source);
        this.host.bus.moduleChanged("context", source);
      });
      return { removed: true };
    }
    const s = this.host.bus.sessions.get(source);
    requireThat(
      s &&
        !s.archivedAt &&
        s.communicationEnabled &&
        this.host.fetchHistory &&
        supportsHistoryIndex(s),
      "source_unavailable",
      404,
    );
    if (action !== "start") requireThat(previous && this.current(previous), "unknown_index", 404);
    const job: HistorySource =
      action === "start"
        ? {
            source,
            operation: randomUUID(),
            generation: randomUUID(),
            epoch: s.bindingEpoch ?? 1,
            follow: input.follow === true,
            state: "indexing",
            cursor: 0,
            gaps: 0,
            count: 0,
            updatedAt: new Date().toISOString(),
          }
        : {
            ...previous!,
            operation: randomUUID(),
            follow: input.follow ?? previous!.follow,
            state: action === "pause" ? "paused" : "indexing",
            updatedAt: new Date().toISOString(),
          };
    if (action === "start" && previous && this.current(previous)) return previous;
    this.host.store.command(this.host.bus, (tx) => {
      if (action === "start") this.store.remove(tx, source);
      this.store.save(tx, job);
      this.host.bus.moduleChanged("context", source);
    });
    if (action === "pause") {
      this.queue.delete(source);
      return job;
    }
    this.queue.add(source);
    await this.pump();
    return this.store.get(source);
  }

  async tick() {
    for (const job of this.store.sources()) {
      if (!this.current(job) || job.state === "paused") continue;
      if (job.state === "indexing" || job.follow) this.queue.add(job.source);
    }
    if (this.queue.size) this.wake();
  }

  private wake() {
    void this.pump().catch((error) => {
      // A failed local write leaves the last durable cursor in place.
      // Recovery retries on the next tick, never in a tight failure loop.
      if (!this.closed) console.error("[keelbay] unable to checkpoint history", error);
    });
  }
  private async pump() {
    if (this.running || this.closed) return;
    this.running = true;
    try {
      if (this.queue.size && !this.closed && !this.host.store.isClosed) {
        const source = this.queue.values().next().value!;
        this.queue.delete(source);
        const job = this.get(source);
        if (!job || job.state === "paused") return;
        const unchanged = () => {
          if (this.closed || this.host.store.isClosed) return false;
          const current = this.get(source);
          return (
            current?.generation === job.generation && current.state !== "paused" && current.operation === job.operation
          );
        };
        const session = structuredClone(this.host.bus.sessions.get(source)!);
        let page;
        try {
          page = await this.host.fetchHistory!(session, job);
        } catch (err) {
          console.error("[keelbay] history fetch unavailable", source, err instanceof Error ? err.message : String(err));
          if (unchanged() && job.state !== "unavailable")
            this.host.store.command(this.host.bus, (tx) => {
              this.store.save(tx, { ...job, state: "unavailable" });
              this.host.bus.moduleChanged("context", source);
            });
          return;
        }
        if (!unchanged()) return;
        if (
          !page.reset &&
          job.cursor === page.cursor &&
          job.length === page.length &&
          job.state !== "indexing" &&
          job.state !== "unavailable"
        )
          return;
        const next = this.host.store.command(this.host.bus, (tx) => {
          // A replacement, rotation or truncation may refer to a different branch.
          // Invalidate the old selection and require fresh owner approval to index.
          if (page.reset || (job.version && job.version !== page.version)) {
            this.store.remove(tx, source);
            const reset: HistorySource = {
              source,
              epoch: job.epoch,
              generation: randomUUID(),
              follow: false,
              state: "paused",
              cursor: 0,
              gaps: 1,
              count: 0,
              updatedAt: new Date().toISOString(),
            };
            this.store.save(tx, reset);
            this.host.bus.moduleChanged("context", source);
            return reset;
          }
          if (!job.version && job.cursor === 0) job.gaps = 0;
          const updated = this.store.append(tx, job, page);
          if (updated.state !== "indexing") this.host.bus.moduleChanged("context", source);
          return updated;
        });
        if (next.state === "indexing") this.queue.add(source);
      }
    } finally {
      this.running = false;
      if (!this.closed && !this.host.store.isClosed && this.queue.size) void setImmediate().then(() => this.wake());
    }
  }
}
