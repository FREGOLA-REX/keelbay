import { isDeepStrictEqual } from "node:util";
import { Rejected, requireThat, type Host } from "./host.js";
import {
  active,
  effectiveCompletionPolicy,
  type Attempt,
  type CompletionPolicy,
  type Revision,
  type Rules,
  type Step,
  type StepSpec,
  type Work,
} from "./model.js";
import { contractVersion } from "./verifier.js";
import { validateOutputs } from "./work-outputs.js";

export type Definition = {
  title?: string;
  objective: string;
  specs: StepSpec[];
  rule?: Revision["rule"];
  completionPolicy?: CompletionPolicy;
  explicitAutoDispatch?: boolean;
  dirty?: Set<string>;
  restart?: { stepId: string; retryOf: string; reason: string; renew: string[] };
};

export function resolveCompletionPolicy(input: {
  actor: string;
  roomId: string;
  specs: readonly Pick<StepSpec, "effect">[];
  requested?: CompletionPolicy;
  previous?: Pick<Revision, "completionPolicy">;
  roomAutoDefault: boolean;
}): CompletionPolicy | undefined {
  const isExplicitlyBoundedLocal = input.specs.length > 0 && input.specs.every((s) => s.effect === "local");
  if (input.requested === "delivery" && !isExplicitlyBoundedLocal) {
    throw new Rejected(422, "delivery_policy_requires_local_steps");
  }
  if (input.previous) {
    const prevPolicy = effectiveCompletionPolicy(input.previous);
    const next =
      input.requested ??
      (prevPolicy === "delivery" && !isExplicitlyBoundedLocal
        ? "owner_acceptance"
        : input.previous.completionPolicy);
    const nextEffective = effectiveCompletionPolicy({ completionPolicy: next });
    if (input.actor !== "user") {
      // W25-DEFECT-01: Enforce monotonic non-user completionPolicy lattice —
      // block delivery -> legacy so expanding a delivery work to non-local steps
      // always escalates to owner_acceptance and can never slip into proxy-accept.
      if (
        (prevPolicy === "owner_acceptance" && nextEffective !== "owner_acceptance") ||
        (prevPolicy === "legacy" && nextEffective === "delivery") ||
        (prevPolicy === "delivery" && nextEffective === "legacy")
      ) {
        throw new Rejected(403, "completion_policy_downgrade");
      }
    }
    if (nextEffective === "delivery" && !isExplicitlyBoundedLocal) {
      throw new Rejected(422, "delivery_policy_requires_local_steps");
    }
    return next;
  }
  return input.requested ?? (input.roomAutoDefault && isExplicitlyBoundedLocal ? "delivery" : undefined);
}

// Materialize only the declared contract. Neither an attempt nor its
// provenance can be supplied by a caller editing a plan.
export function stepSpec(step: Step): StepSpec {
  const { current, revision, retained, recheck, assignee, instructionOrigins, ...fields } = step;
  return { ...fields, assignee: assignee.sessionId };
}

export function requireResultConsent(host: Host, actor: string, owner: string, sessionId: string) {
  requireThat(
    actor === "user" && owner === "user" && host.bus.sessions.get(sessionId)?.adapterId === "codex-native",
    "native_result_not_authorized",
    403,
  );
}

const signature = ({ current, revision, retained, recheck, instructionOrigins, ...spec }: Step) => spec;

export function prepareSteps(
  host: Host,
  actor: string,
  w: Work,
  previousRule: Rules | undefined,
  definition: Definition,
  access: {
    deliveryState(attempt: Attempt): string | undefined;
    needsRelease(work: Work, step: Step): boolean;
    check(step: Step): void;
  },
) {
  const { roomId, owner } = w;
  const { objective, specs, rule, completionPolicy, dirty = new Set<string>() } = definition;
  const nextRule = rule && host.service<Rules>(rule.module);
  const nextWorkView = { ...w, rule, completionPolicy };
  const pendingContracts = new Map<string, string>();
  const next: Step[] = specs.map((spec) => {
    validateOutputs(spec);
    const assignee = host.bind(roomId, spec.assignee);
    requireThat(assignee.sessionId !== owner, "cannot_delegate_to_self", 422);
    if (spec.approveResult) requireResultConsent(host, actor, owner, assignee.sessionId);
    const old = w.steps.find((s) => s.id === spec.id);
    const step: Step = { ...spec, assignee, revision: old?.revision ?? 0 };
    // Absent optional properties must compare the same before and after SQLite hydration.
    if (step.approveResult === undefined) delete step.approveResult;
    if (step.checks === undefined) delete step.checks;
    if (step.environment === undefined) delete step.environment;
    if (step.effect === undefined) delete step.effect;
    if (step.sources === undefined) delete step.sources;
    if (step.criteria === undefined) delete step.criteria;
    if (step.requireInputReview === undefined) delete step.requireInputReview;
    if (step.requiredResources === undefined) delete step.requiredResources;
    if (step.blindDraftId === undefined) delete step.blindDraftId;
    if (step.reviewMode === undefined) delete step.reviewMode;
    if (step.requireReview === undefined) delete step.requireReview;
    // W24-DEFECT-08: Evaluate automatic-attempt invalidation against nextRule & nextWorkView,
    // covering both rule module switches and rule removal (w.rule set, rule undefined).
    if (old?.current && w.rule) {
      const a = active(w, old);
      const state = a && access.deliveryState(a);
      if (
        a?.automatic &&
        !a.items &&
        (!state || state === "held" || state === "queued") &&
        !nextRule?.automatic(nextWorkView)
      )
        dirty.add(step.id);
    }
    // W25-DEFECT-05: Invalidate active attempts whenever rule switches/removal or
    // rule data/completionPolicy changes alter contractVersion (rules.inputs/dependencies),
    // while preserving L2->L3 promotion (undefined -> rule with unchanged contractVersion)
    // and the pendingContracts fast-path for local same-rule revisions.
    const contractChanged =
      Boolean(old) && contractVersion(old!, previousRule, w) !== contractVersion(step, nextRule, nextWorkView);
    if (
      !old ||
      w.objective !== objective ||
      !isDeepStrictEqual(signature(step), signature(old)) ||
      (old.current && access.needsRelease(nextWorkView, step)) ||
      (old.current && (contractChanged || (Boolean(w.rule) && rule?.module !== w.rule?.module)))
    )
      dirty.add(step.id);
    if (
      old?.current &&
      dirty.has(step.id) &&
      previousRule &&
      nextRule &&
      step.effect === "local" &&
      w.objective === objective &&
      nextRule === previousRule
    ) {
      const identity = ({ criteria, checks, ...rest }: ReturnType<typeof signature>) => rest;
      const dependencies = (r: Rules, x: Work, t: Step) => [
        r.dependencies(x, t),
        r.inputs(x, t).map((i) => [i.stepId, i.item]),
      ];
      // W24-OBS-P3-01: Pass nextWorkView (with updated completionPolicy) into contractVersion & dependencies.
      if (
        contractVersion(old, previousRule, w) !== contractVersion(step, nextRule, nextWorkView) &&
        isDeepStrictEqual(identity(signature(old)), identity(signature(step))) &&
        isDeepStrictEqual(dependencies(previousRule, w, old), dependencies(nextRule, nextWorkView, step))
      )
        pendingContracts.set(step.id, old.current);
    }
    if (old && !dirty.has(step.id)) return { ...old };
    if (old?.instructionOrigins) step.instructionOrigins = old.instructionOrigins;
    access.check(step);
    return step;
  });
  return { next, dirty, pendingContracts };
}
