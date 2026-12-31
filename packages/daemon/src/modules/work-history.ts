import { messageId } from "./work-dispatch.js";
import type { UnitOfWork } from "@keelbay/core";
import type { Host, TurnOrigin } from "./host.js";
import { active, type Attempt, type Work } from "./model.js";

// History is optional input. Never turn it into a declared work input, a
// learning supply, or a public grant ID. Freeze its provenance when the
// worker submits, using the same edges as the owner's access history.
export const historyRef = (attempt: string) => "history:" + attempt;

export class WorkHistory {
  private readonly open = new Map<string, Map<string, { attempt: Attempt; workId: string }>>();

  constructor(private readonly host: Host) {}

  // A projection only. Rebuilt on load. Do not scan completed work on
  // every search or infer the current assignment from the last work_get.
  track(w: Work, previous?: Work, tx?: UnitOfWork) {
    const update = () => {
      if (previous) for (const step of previous.steps) {
        const a = active(previous, step);
        if (!a) continue;
        const set = this.open.get(a.assignee.sessionId);
        if (set?.delete(a.id) && !set.size) this.open.delete(a.assignee.sessionId);
      }
      if (w.control === "cancelled") return;
      for (const step of w.steps) {
        const a = active(w, step);
        if (!a || a.items || a.pendingResult) continue;
        const actor = a.assignee.sessionId;
        const set = this.open.get(actor) ?? new Map();
        set.set(a.id, { attempt: a, workId: w.workId });
        this.open.set(actor, set);
      }
    };
    if (tx) tx.afterCommit(update);
    else update();
  }

  assignment(actor: string, attemptId: string) {
    return this.open.get(actor)?.get(attemptId);
  }

  record(tx: UnitOfWork, actor: string, turn: TurnOrigin | undefined, grants: ReadonlySet<string>) {
    const pending = this.open.get(actor);
    if (!pending || !grants.size) return;
    const epoch = this.host.bus.sessions.get(actor)?.bindingEpoch ?? 1;
    const parents = [...grants].map(id => "grant:" + id);
    for (const { attempt: a } of pending.values()) {
      // The native credential identifies one assignment. A session-level
      // client has no such boundary. Protect all its dispatched attempts.
      if (a.assignee.epoch !== epoch || (turn && turn.assignment !== a.id)) continue;
      if (!turn) {
        const delivery = this.host.bus.deliveriesForMessage(messageId(a.id))[0];
        if (!delivery?.submissionId) continue;
      }
      this.host.store.provenance.link(tx, historyRef(a.id), parents);
    }
  }

  resources(a: Attempt) {
    const ref = historyRef(a.id);
    return this.host.store.provenance.parents(ref).length ? [ref] : [];
  }
}
