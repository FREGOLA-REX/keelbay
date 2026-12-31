import type { UnitOfWork } from "@keelbay/core";
import type { Host } from "./host.js";
import { active, effectiveCompletionPolicy, type Attempt, type Work } from "./model.js";
import { answerDispatchedForCurrentSteps, answerRef, currentQuestion } from "./work-clarification.js";
import { assignmentText, missingResult, readDispatched } from "./work-guidance.js";

const dispatchKey = (ref: string) => "module_" + ref;
export const messageId = (ref: string) => "msg_" + dispatchKey(ref);
// A late, authenticated submission has its own receipt even when the native
// invocation previously ended without a result.
export const returnRef = (attempt: Attempt, missing = false) => (missing ? "receipt_missing_" : "receipt_") + attempt.id;

type DispatchRules = {
  sealed(w: Work): boolean;
  isDelivered(w: Work): boolean;
  canNotify(w: Work, a: Attempt, missing: boolean): boolean;
  pending(w: Work, a: Attempt): boolean;
  canResume(w: Work): boolean;
};

// The work record is the outbox. Both normal commands and restart derive
// exactly the same transport identifiers. The bus owns delivery state.
export class WorkDispatch {
  constructor(private readonly host: Host, private readonly rules: DispatchRules) {}

  /** At most one intent per active attempt. Recovery derives it from durable facts. */
  private attempts(w: Work) {
    if (currentQuestion(w, this.host)) return [];
    return w.steps.flatMap((step) => {
      const a = active(w, step);
      if (!a) return [];
      const missing = !!a.turnEnded && !a.items;
      const receipt = !!a.items || missing;
      if (receipt ? !this.rules.canNotify(w, a, missing) : !this.rules.pending(w, a)) return [];
      const ref = receipt ? returnRef(a, missing) : a.id;
      return [{ step, a, ref, receipt, missing }];
    });
  }

  private answer(w: Work) {
    const q = currentQuestion(w, this.host);
    if (q?.answer && this.rules.canResume(w)) return answerRef(q);
  }

  ids(w: Work) {
    const answer = this.answer(w);
    return answer ? [messageId(answer)] : this.attempts(w).map(({ ref }) => messageId(ref));
  }

  private retirableDispatches(w: Work): Array<{ id: string; detail: string }> {
    const { bus } = this.host;
    const closed = w.control === "cancelled" || !!this.rules.sealed(w);
    const deliveredWork = this.rules.isDelivered(w);
    const current = new Set(w.steps.map((s) => s.current));
    const suspended = new Set(w.steps.map((s) => s.retained));
    const question = currentQuestion(w, this.host);
    // W18-DEFECT-02: Only permanently retire a queued/held step receipt once a superseding
    // clarification answer for the current attempt set has actually been dispatched/submitted
    // to `w.owner`. While a question is unanswered OR its answer is still queued/held,
    // `attempts()` + `admit()` prevent premature wake without irreversibly cancelling
    // `msg_module_receipt_<a.id>`, so if a room boundary/access change invalidates the
    // question before delivery, `recover()`/`flushPending()` cleanly wakes the coordinator.
    const supersededByAnswer = answerDispatchedForCurrentSteps(w, this.host);
    const out: Array<{ id: string; detail: string }> = [];
    for (const q of w.questions ?? []) {
      if (q.answer) {
        const id = messageId(answerRef(q));
        const msg = bus.getMessage(id);
        const ownerMismatch =
          msg &&
          (w.owner === "user" || bus.deliveriesForMessage(id).some((d) => d.recipientSessionId !== w.owner));
        if (msg && (closed || deliveredWork || q !== question || ownerMismatch)) {
          out.push({ id, detail: "This question no longer applies." });
        }
      }
    }
    for (const a of w.attempts) {
      const retired = closed || !current.has(a.id);
      // Held/queued work that can never resume must not linger in the
      // member's inbox. A suspended dependent can still be reinstated.
      if (retired && (closed || !suspended.has(a.id)) && !a.items && bus.getMessage(messageId(a.id)))
        out.push({ id: messageId(a.id), detail: "The assignment has been superseded or closed." });
      for (const missing of [true, false]) {
        const id = messageId(returnRef(a, missing));
        const msg = bus.getMessage(id);
        if (!msg) continue;
        const ownerMismatch =
          w.owner === "user" || bus.deliveriesForMessage(id).some((d) => d.recipientSessionId !== w.owner);
        if (
          !ownerMismatch &&
          (missing ? !!a.turnEnded && !retired && !a.items : !deliveredWork && !!a.notifyOwner && !retired && !supersededByAnswer)
        )
          continue;
        out.push({ id, detail: "This result no longer needs a coordinator response." });
      }
    }
    return out;
  }

  /** True when any queued/held dispatch for `w` is eligible for retirement in `stage()`. */
  needsStage(w: Work): boolean {
    const { bus } = this.host;
    return this.retirableDispatches(w).some(({ id }) =>
      bus.deliveriesForMessage(id).some((d) => d.state === "queued" || d.state === "held"),
    );
  }

  stage(tx: UnitOfWork, w: Work) {
    const { bus } = this.host;
    const pending: string[] = [];
    const policy = effectiveCompletionPolicy(w);
    for (const { id, detail } of this.retirableDispatches(w)) {
      bus.retireDispatch(tx, id, detail);
    }
    // Only a pointer crosses the transport boundary. The coordinator must
    // read the answer through Work with live access to the exact evidence.
    const answer = this.answer(w);
    if (answer) {
      const id = messageId(answer);
      const answerSuffix =
        policy === "delivery"
          ? "Bounded local work completes automatically upon delivery without calling keelbay_work_accept."
          : policy === "owner_acceptance"
            ? "Final acceptance belongs to the human owner; do not call keelbay_work_accept."
            : "After acceptance reply once to this receipt with keelbay_send, notify=false.";
      if (!bus.getMessage(id)) bus.enqueueDispatch(tx, {
        conversationId: w.roomId,
        senderId: "user",
        target: { kind: "participant", id: this.host.member(w.roomId, w.owner)!.participantId },
        source: "gateway",
        idempotencyKey: dispatchKey(answer),
        dispatch: { module: "work", ref: answer },
        traceId: "work_" + w.workId,
        text: `Work ${w.workId} · the user answered your question. ${readDispatched} Check clarification.answer.text and the current evidence. This grants no permissions. Continue within the authorized scope. ${answerSuffix}`,
      });
      return [id];
    }
    for (const { a, step, ref, receipt, missing } of this.attempts(w)) {
      const id = messageId(ref);
      if (!bus.getMessage(id)) {
        const worker = this.host.member(w.roomId, a.assignee.sessionId)!.participantId;
        const owner = w.owner === "user" ? "user" : this.host.member(w.roomId, w.owner)!.participantId;
        bus.enqueueDispatch(tx, {
          conversationId: w.roomId,
          senderId: receipt ? worker : owner,
          target: { kind: "participant", id: receipt ? owner : worker },
          source: w.owner === "user" && !a.automatic ? "user" : "gateway",
          idempotencyKey: dispatchKey(ref),
          sourceVersions: receipt ? undefined : step.instructionOrigins,
          dispatch: { module: "work", ref, ...(!receipt && a.approveResult ? { approveResult: true } : {}) },
          causalParentIds: receipt ? [messageId(a.id)] : undefined,
          traceId: "work_" + w.workId,
          text: missing
            ? [
                a.turnEnded!.outcome === "connection_lost"
                  ? `Work ${w.workId} · step ${step.id} · attempt ${a.id} lost its connection before a result was confirmed.`
                  : `Work ${w.workId} · step ${step.id} · attempt ${a.id} ended without a result (${a.turnEnded!.outcome}).`,
                `${readDispatched} Do not accept this step or count a chat reply as evidence.`,
                missingResult(a.turnEnded!.outcome, step).instruction,
              ].join("\n")
            : receipt
              ? a.changeRequests?.length
                ? `Work ${w.workId} · ${step.id} requested changes. ${readDispatched} Follow the current evidence and decision options. Use Work to record your decision. Do not report a resolution in chat before it succeeds.`
                : policy === "delivery"
                  ? `Work ${w.workId} · ${step.id} returned. ${readDispatched} Review the current evidence, then act within your room permissions. Bounded local work completes automatically upon delivery without calling keelbay_work_accept.`
                  : policy === "owner_acceptance"
                    ? `Work ${w.workId} · ${step.id} returned. ${readDispatched} Review the current evidence, then act within your room permissions. Final acceptance belongs to the human owner; do not call keelbay_work_accept.`
                    : `Work ${w.workId} · ${step.id} returned. ${readDispatched} Review the current evidence, then act within your room permissions. After acceptance, send one verified answer with keelbay_send, notify=false, replying to this receipt. It reaches the user in the original room.`
              : assignmentText(w, step, a),
        });
      }
      pending.push(id);
    }
    return pending;
  }
}
