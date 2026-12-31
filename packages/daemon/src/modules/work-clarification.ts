import type { RoomQuestions, UnitOfWork, WorkQuestion } from "@keelbay/core";
import { z } from "zod";
import { type Host, id, requireThat, text } from "./host.js";
import { change, type Work } from "./model.js";
import { attemptSelection, stepsIdentity } from "./work-guidance.js";
import type { WorkService } from "./work.js";

const base = change.omit({ idempotencyKey: true });
const ask = base.extend({
  selection: z.string().length(32).describe("Copy askUser.selection from the current keelbay_work_get."),
  question: text.max(512),
  reason: text.max(1024).describe("Explain why the evidence leaves a choice only the user can make."),
  options: z
    .array(
      z.strictObject({
        label: text.max(160),
        consequence: text.max(512),
        recommended: z.boolean().optional(),
      }),
    )
    .min(2)
    .max(5)
    .optional(),
});
const answer = base.extend({ questionId: id.length(32), answer: text });

// One user decision per exact set of returned attempts. A changed selection
// or room policy/trust boundary is a new decision. Older questions remain in the human owner's history.
export function currentQuestion(w: Work, host?: Host) {
  const q = w.questions?.at(-1);
  if (!q || q.actor !== w.owner || w.control === "cancelled") return;
  const attemptsMatch = q.attemptKey
    ? q.attemptKey === stepsIdentity(w)
    : q.revision === w.revision && q.id === attemptSelection(w, host);
  if (!attemptsMatch) return;
  if (host) {
    if (q.trustTopology === undefined) {
      // W10-DEFECT-02: Fail closed for legacy WorkQuestion records lacking persisted boundary metadata —
      // require exact boundary-salted `attemptSelection(w, host)` match so a room trust/access/policy change
      // always invalidates legacy questions instead of skipping validation or blocking `keelbay_work_ask`.
      if (q.id !== attemptSelection(w, host)) return;
    } else if (
      q.trustTopology !== host.roomTrustTopology(w.roomId) ||
      q.roomAccessRevision !== host.roomRevision(w.roomId) ||
      q.roomPolicyRevision !== (host.bus.roomState.get(w.roomId)?.policyRevision ?? "0")
    ) {
      return;
    }
  }
  return q;
}

// A coordinator may copy the entire argument object into work_ask.
// Keep the explanation outside those arguments and out of a pending question.
export function questionOffer(w: Work, host?: Host) {
  return {
    questionGuidance: "Optional only. askUser contains arguments for a new question, not a pending decision or approval. " +
      "If the goal and evidence settle the next action, proceed within existing permissions. " +
      "Ask only for a missing decision that belongs to the user.",
    askUser: { workId: w.workId, expectedRevision: w.revision, selection: attemptSelection(w, host) },
  };
}

export function waitingForUser(w: Work, host?: Host) {
  const q = currentQuestion(w, host);
  return q && !q.answer;
}

export const answerRef = (q: WorkQuestion) => "receipt_answer_" + q.id;

/**
 * W18-DEFECT-02: True once a clarification answer for the current attempt set has
 * already been dispatched/submitted to `w.owner`. Scoped strictly to `stepsIdentity(w)`
 * (or legacy `w.revision`) and `q.actor === w.owner` so newer attempts/steps are never suppressed.
 */
export function answerDispatchedForCurrentSteps(w: Work, host: Pick<Host, "bus">): boolean {
  if (w.owner === "user" || !w.questions?.length) return false;
  const stepKey = stepsIdentity(w);
  return w.questions.some(
    (q) =>
      Boolean(q.answer) &&
      q.actor === w.owner &&
      (q.attemptKey ? q.attemptKey === stepKey : q.revision === w.revision) &&
      host.bus
        .deliveriesForMessage("msg_module_" + answerRef(q))
        .some(
          (d) =>
            d.recipientSessionId === w.owner &&
            (d.state === "dispatching" || d.state === "submitted" || d.state === "uncertain"),
        ),
  );
}

// A question is a decision on returned evidence. Do not interrupt active
// assignments, replace approvals or ask a user to resolve a missing tool.
export function returnedEvidence(steps: { status: string }[]) {
  return steps.some(s => s.status !== "waiting") &&
    steps.every(s => ["delivered", "awaiting_review", "waiting"].includes(s.status));
}

// Keep only candidate IDs in memory. Rebuild on load. No question, owner,
// grant or decision is cached. A source withdrawal may change eligibility
// without writing a single Work record.
export class QuestionIndex {
  private readonly candidates = new Set<string>();

  track(w: Work, tx?: UnitOfWork) {
    const was = this.candidates.has(w.workId);
    const pending = !!waitingForUser(w);
    if (was === pending) return;
    const set = (add: boolean) => add ? this.candidates.add(w.workId) : this.candidates.delete(w.workId);
    tx?.rollback(() => set(was));
    set(pending);
  }

  rooms(records: ReadonlyMap<string, Work>, actionable: (w: Work) => boolean) {
    if (!this.candidates.size) return;
    const rooms: RoomQuestions = Object.create(null);
    for (const id of this.candidates) {
      const w = records.get(id);
      if (!w || !actionable(w)) continue;
      const prior = rooms[w.roomId];
      rooms[w.roomId] = prior ? { count: prior.count + 1 } : { count: 1, workId: id };
    }
    return rooms;
  }
}

export function registerClarifications(
  host: Host,
  work: Pick<WorkService, "mutate">,
  eligible: ((w: Work) => boolean) | { canAsk: (w: Work) => boolean; canAnswer: (w: Work) => boolean },
) {
  const canAsk = typeof eligible === "function" ? eligible : eligible.canAsk;
  const canAnswer = typeof eligible === "function" ? eligible : eligible.canAnswer;
  host.tool(
    "keelbay_work_ask",
    "As coordinator, ask the user one necessary decision on returned work. Copy askUser from work_get and add question, reason and optional options with consequences (at most one option may carry recommended: true as a non-binding hint; it never preselects, approves, or accepts). End this turn. Do not send a second question in chat. A reply will return to you. This never approves an action or accepts work.",
    ask, false,
    (actor, input) => {
      const { selection, question, reason, options } = input;
      const command = { ...input, idempotencyKey: "ask-" + selection };
      return work.mutate(actor, "ask", command, w => {
        requireThat(actor !== "user" && w.owner === actor, "purpose_denied", 403);
        requireThat(selection === attemptSelection(w, host) && !currentQuestion(w, host) && canAsk(w), "question_unavailable");
        requireThat(!options || new Set(options.map(o => o.label)).size === options.length, "duplicate_option", 422);
        requireThat(!options || options.filter(o => o.recommended === true).length <= 1, "multiple_recommended_options", 422);
        const normalizedOptions = options?.map(({ label, consequence, recommended }) => ({
          label,
          consequence,
          ...(recommended === true ? { recommended: true } : {}),
        }));
        const boundary = host.roomBoundaryState(w.roomId);
        (w.questions ??= []).push({
          id: selection,
          revision: w.revision,
          actor,
          actorEpoch: host.grant(w.roomId, actor)!.epoch,
          at: new Date().toISOString(),
          question,
          reason,
          ...(normalizedOptions ? { options: normalizedOptions } : {}),
          attemptKey: stepsIdentity(w),
          trustTopology: boundary.trustTopology,
          roomAccessRevision: boundary.roomAccessRevision,
          roomPolicyRevision: boundary.roomPolicyRevision,
        });
      });
    },
    actor => actor !== "user" && host.canDelegate(actor),
  );
  host.tool(
    "keelbay_work_answer",
    "Answer this work question once. Only its original coordinator can resume from the answer.",
    answer, false,
    (actor, input) => {
      const command = { ...input, idempotencyKey: "answer-" + input.questionId };
      return work.mutate(actor, "answer", command, w => {
        const q = currentQuestion(w, host);
        requireThat(q && q.id === input.questionId && !q.answer && canAnswer(w), "question_unavailable");
        q.answer = { text: input.answer, at: new Date().toISOString() };
      });
    },
    actor => actor === "user",
  );
}
