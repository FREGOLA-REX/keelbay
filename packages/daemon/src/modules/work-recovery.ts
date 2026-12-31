import { z } from "zod";
import { type Host, id, requireThat } from "./host.js";
import { active, type Rules, type Step, type Work } from "./model.js";
import { digest } from "./publications.js";
import { stepSpec, type Definition } from "./work-revision.js";

export const replacement = z.strictObject({
  sessionId: id,
  preview: z.string().length(64),
  approveResults: z.array(id).max(24).optional(),
});

type RecoveryAccess = {
  needsRelease(step: Step): boolean;
  canReceive(step: Step): boolean;
};

// Only a missing result or an inconclusive local review may move through this shortcut.
// A fixed roster owns its selection semantics. A revision would also void
// any existing external clearances, which requires a full plan decision.
export function recoveryOptions(
  host: Host, w: Work, s: Step, status: string, rules: Rules | undefined, access: RecoveryAccess,
) {
  if (w.owner !== "user" || w.control !== "active" || s.effect !== "local" ||
      (w.rule && !rules?.reassignable) ||
      host.bus.roomState.get(w.roomId)?.paused) return;
  const attempt = active(w, s);
  if (!attempt || attempt.pendingResult) return;
  if (attempt.items
    ? status !== "awaiting_review" || !attempt.reviewGap
    : !["awaiting_submission", "failed", "cancelled"].includes(status)) return;
  if (w.steps.some(step => (step.current && access.needsRelease(step)) ||
      !host.current(w.roomId, step.assignee))) return;
  const affected = rules?.dependents(w, new Set([s.id])) ?? new Set([s.id]);
  const later = w.steps.filter(step => step !== s && affected.has(step.id));
  // W11-DEFECT-08: Only downstream steps whose assignee still holds valid `codexAccess` may renew `approveResult`.
  const renewing = later.filter(
    step => step.approveResult && Boolean(host.codexAccess(w.roomId, step.assignee.sessionId)?.revision),
  );
  const automatic = !!rules?.automatic(w);
  const consent = (binding: Step["assignee"]) => ({
    binding, pin: host.agentPin(binding.sessionId), codex: host.codexAccess(w.roomId, binding.sessionId)?.revision,
    alias: host.bus.sessions.get(binding.sessionId)?.alias,
  });
  const pending = renewing.map(step => [step.id, consent(step.assignee)]);
  const choices = [];
  // Never fold an existing producer and its independent reviewer into a
  // single seat. Reorganizing roles remains a separate plan edit.
  const allocated = new Set(w.steps.map(step => step.assignee.sessionId));
  const roomBoundary = host.roomBoundaryState(w.roomId);
  for (const member of host.bus.memberships) {
    if (member.conversationId !== w.roomId || member.leftAt || !member.permissions.includes("write")) continue;
    const sessionId = host.bus.participants.get(member.participantId)?.sessionId;
    if (!sessionId || allocated.has(sessionId) || !host.member(w.roomId, sessionId)) continue;
    const assignee = host.bind(w.roomId, sessionId);
    if (!access.canReceive({ ...s, assignee })) continue;
    const binding = consent(assignee);
    // W11-DEFECT-08: Bind `automatic`, `status`, `Boolean(attempt.items)`, and `Boolean(attempt.reviewGap)`
    // into the preview digest so a late submission landing in `reviewGap` invalidates a stale reassignment preview.
    const preview = digest([
      w.workId,
      w.revision,
      attempt.id,
      binding,
      pending,
      roomBoundary,
      automatic,
      status,
      Boolean(attempt.items),
      Boolean(attempt.reviewGap),
    ]);
    choices.push({ sessionId, epoch: assignee.epoch, preview, codex: !!binding.codex });
  }
  return { choices, automatic, affected: later.map(step => step.id), renew: renewing.map(step => step.id) };
}

export function reassign(
  w: Work, s: Step, options: ReturnType<typeof recoveryOptions>,
  request: z.infer<typeof replacement>, retryOf?: string, reason?: string,
): Definition {
  requireThat(retryOf && reason && s.current === retryOf && options, "reassignment_changed");
  const choice = options.choices.find(c => c.sessionId === request.sessionId && c.preview === request.preview);
  requireThat(choice, "reassignment_changed");
  const approvals = new Set(request.approveResults);
  const approve = approvals.delete(s.id);
  requireThat(
    (!approve || choice.codex) && [...approvals].every(id => options.renew.includes(id)),
    "native_result_not_authorized", 403,
  );
  return {
    objective: w.objective,
    rule: w.rule,
    specs: w.steps.map(step => {
      const spec = stepSpec(step);
      if (step !== s) return spec;
      return { ...spec, assignee: choice.sessionId, approveResult: approve ? true : undefined };
    }),
    restart: { stepId: s.id, retryOf, reason, renew: [...approvals] },
  };
}
