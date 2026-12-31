import { answerRef, currentQuestion } from "./work-clarification.js";
import type { AcceptanceRef, AcceptanceState, Message, UnitOfWork } from "@keelbay/core";
import { type Host, type TurnOrigin, requireThat } from "./host.js";
import { active, delivered, revisionFor, type AcceptanceDecision, type Revision, type Step, type Work } from "./model.js";
import { hashOf } from "./publications.js";

type WorkChecks = {
  owns(actor: string, w: Work): boolean;
  complete(w: Work): boolean;
  needsRelease(w: Work, step: Step): boolean;
  verificationIds(w: Work, step: Step): string[];
};

// Work owns execution and step checks. This module applies those checks
// to the append-only decisions for the exact revision being requested.
export class WorkAcceptance {
  constructor(
    private readonly host: Host,
    private readonly records: ReadonlyMap<string, Work>,
    private readonly rules: WorkChecks,
  ) {}

  // While an existing decision is temporarily suspended it must still
  // prevent another dispatch or adoption of the same revision.
  sealed(w: Work) {
    return this.host.store.acceptances.active(w.workId, w.revision);
  }

  private readonly checking = new Set<string>();

  private available(w: Work) {
    return this.host.checkOnce(w, () => {
      if (this.checking.has(w.workId)) return false;
      this.checking.add(w.workId);
      try {
        return this.rules.complete(w);
      } finally {
        this.checking.delete(w.workId);
      }
    });
  }

  private effective(w: Work, workRevision: number, complete?: boolean) {
    return workRevision === w.revision && (complete ?? this.available(w));
  }

  adopted(w: Work) {
    return this.history(w).find(a => a.status === "active");
  }

  // Only a grant explicitly supporting a past revision can resolve a
  // superseded decision. Never use a historical version as a current one.
  forRelease(w: Work, acceptanceId: string, supportPrevious: boolean) {
    const acceptance = this.host.acceptanceHistory(w.workId).find(a => a.id === acceptanceId);
    if (!acceptance) return;
    if (acceptance.status === "active") {
      if (this.effective(w, acceptance.workRevision)) return { acceptance, version: w, current: true };
      return;
    }
    if (acceptance.status !== "superseded" || !supportPrevious) return;
    const previous = revisionFor(w, acceptance.workRevision);
    if (!previous || previous === w) return;
    const version = { ...w, ...previous };
    if (this.rules.complete(version)) return { acceptance, version, current: false };
  }

  history(w: Work, complete?: boolean) {
    const records = this.host.acceptanceHistory(w.workId);
    if (!records.some((a) => a.status === "active")) return records;
    // An accepted reply may itself support a later work or an approved
    // note. Follow exact decisions, never a mutable "latest work" pointer.
    return records.map((a) =>
      a.status === "active" && !this.effective(w, a.workRevision, complete)
        ? { ...a, status: "suspended" as const, invalidatedByRef: "source_authority" }
        : a,
    );
  }

  decision(ref: AcceptanceRef): AcceptanceState {
    return this.decisions([ref])[ref.id] ?? "unavailable";
  }

  /** An adopted result can be addressed to its receipt, the request that
   * started this work, or just the room. Only the live receipt turn proves
   * those addresses equivalent. Never infer work from text or recency. */
  report(actor: string, roomId: string, parent?: Message, turn?: TurnOrigin) {
    const direct = parent?.dispatch?.module === "work";
    const receipt = direct ? parent : turn?.messageId ? this.host.sourceMessage(turn.messageId) : undefined;
    if (
      receipt?.conversationId !== roomId ||
      receipt.dispatch?.module !== "work" ||
      !receipt.dispatch.ref.startsWith("receipt_") ||
      !receipt.traceId.startsWith("work_")
    )
      return;
    const w = this.records.get(receipt.traceId.slice("work_".length));
    if (!w || w.roomId !== roomId || w.owner !== actor) return;
    if (!direct) {
      if (!turn || (parent && parent.id !== w.roomRequest?.messageId)) return;
      if (parent) requireThat(parent.revision === w.roomRequest?.revision, "request_changed");
      // Recheck the delivery, revision, binding and read permission even
      // when the caller supplied only a room or a readable user message.
      this.host.turnSource(actor, turn);
    }
    if (!this.rules.owns(actor, w)) return;
    const adopted = this.history(w).find((a) => a.status === "active" || a.status === "suspended");
    const ref = receipt.dispatch.ref;
    if (!adopted) return;
    const q = currentQuestion(w, this.host);
    if (!adopted.attemptIds.some(id => "receipt_" + id === ref) &&
        !(q?.answer && answerRef(q) === ref)) return;
    requireThat(adopted.status === "active", "acceptance_unavailable");
    return { receipt, ref: { workId: w.workId, id: adopted.id } };
  }

  /** Revalidate by immutable acceptance ID. A later acceptance for the
   * same work, or even the same retained attempt, cannot revive a reply. */
  decisions(refs: AcceptanceRef[]) {
    const status: Record<string, AcceptanceState> = Object.create(null);
    const grouped = new Map<string, Set<string>>();
    for (const { workId, id } of refs) {
      let ids = grouped.get(workId);
      if (!ids) grouped.set(workId, (ids = new Set()));
      ids.add(id);
    }
    for (const [workId, ids] of grouped) {
      const w = this.records.get(workId);
      if (w) for (const a of this.history(w)) if (ids.has(a.id)) status[a.id] = a.status;
    }
    return status;
  }

  commit(tx: UnitOfWork, work: Work, priorRevision?: number, adoption?: AcceptanceDecision) {
    if (priorRevision !== undefined && work.revision !== priorRevision)
      this.host.store.acceptances.retire(tx, work.workId, `work:${work.workId}@${work.revision}`, "superseded");
    if (adoption) return this.recordAcceptance(tx, work, adoption);
  }

  private recordAcceptance(tx: UnitOfWork, w: Work, decision: AcceptanceDecision) {
    const bindingsSnapshot = w.steps.flatMap((s) => {
      const a = active(w, s);
      return a
        ? [
            {
              stepId: s.id,
              revision: s.revision,
              attemptId: a.id,
              assignee: a.assignee,
              inputs: a.inputs.map((i) => i.ref),
              outputs: a.items?.map((i) => i.ref) ?? [],
              consumed: a.consumption?.refs,
              verifications: this.rules.verificationIds(w, s),
              hashes: a.items?.map((i) => hashOf(i)),
              reviewer: a.review?.actor,
              reviewerEpoch: a.review?.actorEpoch,
              reviewTime: a.review?.at,
            },
          ]
        : [];
    });
    const question = currentQuestion(w, this.host);
    return this.host.store.acceptances.record(
      tx,
      {
        ...decision,
        workId: w.workId,
        workRevision: w.revision,
        ...(question?.answer ? { questionId: question.id } : {}),
        bindingsSnapshot,
      },
      w.steps.flatMap((s) => (s.sources ?? []).filter((t) => "messageId" in t)),
    );
  }

  restore(w: Work) {
    this.migrateAcceptances(w);
    // Earlier plans could be accepted without clearance for an external effect.
    if (this.sealed(w) && w.steps.some(s => this.rules.needsRelease(w, s) && !active(w, s)?.clearance)) {
      const { store } = this.host;
      store.tx.run(tx => store.acceptances.retire(tx, w.workId, "unverified_scope", "invalidated"));
    }
  }

  // Migrate v1 exactly once. A historical record never establishes validity by itself.
  private migrateAcceptances(work: Work) {
    type Legacy = Revision & { accepted?: AcceptanceDecision };
    if (![...work.history, work].some((r) => (r as Legacy).accepted)) return;
    const { store } = this.host;
    // Operate strictly on a deep clone inside the SQLite transaction so a rolled-back
    // transaction (`SQLITE_BUSY` / disk fault) NEVER leaves live in-memory `work` mutated.
    const nextWork = structuredClone(work);
    store.tx.run((tx) => {
      for (const rev of [...nextWork.history, nextWork] as Legacy[]) {
        const prior = rev.accepted;
        if (!prior) continue;
        const version = { ...nextWork, ...rev };
        this.recordAcceptance(tx, version, prior);
        const complete =
          prior.attemptIds.length === rev.steps.length &&
          rev.steps.every((step) => {
            const a = active(version, step);
            return (
              a &&
              prior.attemptIds.includes(a.id) &&
              delivered(version, step) &&
              step.revision === a.stepRevision &&
              this.host.current(nextWork.roomId, step.assignee) &&
              (step.sources ?? []).every((src) => {
                if (!("messageId" in src)) return false;
                const message = this.host.bus.getMessage(src.messageId);
                return (
                  message?.revision === src.revision &&
                  a.inputs.some((i) => i.ref === `message:${src.messageId}@${src.revision}`)
                );
              })
            );
          });
        if (rev !== nextWork || !complete)
          store.acceptances.retire(
            tx,
            nextWork.workId,
            "legacy:" + rev.revision,
            rev === nextWork ? "invalidated" : "superseded",
          );
        delete rev.accepted;
      }
      store.putRecord(tx, "work", nextWork.workId, nextWork);
      tx.afterCommit(() => {
        for (const rev of [...work.history, work] as Legacy[]) delete rev.accepted;
      });
    });
  }
}
