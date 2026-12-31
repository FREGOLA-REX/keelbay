import { markedSubjects, sameOutput } from "./work-review.js";
import { isStepOutput } from "@keelbay/core";
import { stepSpec } from "./work-revision.js";
import { outputName, validateOutputCheck } from "./work-outputs.js";
import { z } from "zod";
import { id, key, type Host, type Plugin, requireThat, text } from "./host.js";
import { active, agentEffect, completionPolicy, projectPin, check, delivered, type Rules, sharedInputGuide, spec, stepOf, type Work } from "./model.js";
import type { WorkService } from "./work.js";

const link = z.strictObject({
  stepId: id, item: id, check: check.optional(),
  review: z.enum(["target", "quoted"]).optional().describe(
    "Mark only review subjects. This requires an explicit decision. Leave supporting inputs unmarked. " +
    "Use quoted to require a verbatim quote from this UTF-8 original for each correction. Use target for ordinary review, omissions or binary material.",
  ),
});
const step = spec.extend({
  dependsOn: z.array(id).max(24).optional(),
  inputs: z.array(link).max(48).optional(),
});
const stepList = <S extends z.ZodObject>(shape: S) =>
  z
    .array(shape)
    .max(24)
    .describe("For edit send only new steps or complete replacements for affected IDs, never unchanged steps.");
const definition = z.strictObject({
  project: projectPin,
  roomId: id,
  title: z.string().trim().min(1).max(160).optional(),
  objective: text
    .optional()
    .describe(
      "Required for new or replacement plans. Omit on a local edit. Changing the whole objective invalidates all results.",
    ),
  mode: z
    .enum(["edit", "replace"])
    .optional()
    .describe(
      "Use edit on existing work for additions and local changes. Only replace when submitting a complete plan.",
    ),
  steps: stepList(step),
  remove: z
    .array(id)
    .min(1)
    .max(24)
    .optional()
    .describe("Only for edit. Remove these step IDs; replace dependent edges in the same request."),
  completionPolicy: completionPolicy.optional(),
  autoDispatch: z
    .boolean()
    .optional()
    .describe("Explicitly authorize automatic start of eligible steps in this revision. Defaults to the room's Auto preset on new plans or inherits on edits."),
  workId: id.optional(),
  expectedRevision: z.int().positive().optional(),
  idempotencyKey: key,
});
type Edge = { id: string; dependsOn: string[]; inputs: z.infer<typeof link>[] };
type AutoDispatchSource = "explicit" | "room_default";
type Graph = {
  edges: Edge[];
  autoDispatch: boolean;
  autoDispatchSource?: AutoDispatchSource;
  autoDispatchPresetId?: string;
};
const graph = (work: Work) => work.rule!.data as Graph;

export function planAutoDispatchOrigin(work: Work): { source: AutoDispatchSource; presetId?: string } {
  if (work.rule?.module !== "plan") return { source: "explicit" };
  const data = graph(work);
  if (data.autoDispatchSource === "room_default") {
    return { source: "room_default", presetId: data.autoDispatchPresetId };
  }
  return { source: "explicit" };
}

export function planEdges(steps: z.infer<typeof step>[]) {
  const byId = new Map(steps.map((s) => [s.id, s]));
  requireThat(byId.size === steps.length, "duplicate_step", 422);
  const edges: Edge[] = steps.map((s) => {
    const inputs = s.inputs ?? [];
    requireThat(!s.requireInputReview || inputs.length, "review_requires_step_outputs", 422);
    const dependsOn = [...new Set([...(s.dependsOn ?? []), ...inputs.map((i) => i.stepId)])].sort();
    requireThat(
      dependsOn.every((d) => byId.has(d)),
      "unknown_dependency",
      422,
    );
    for (const link of inputs) validateOutputCheck(byId.get(link.stepId)!.produces, link);
    requireThat(
      new Set(inputs.map((i) => JSON.stringify([i.stepId, i.item]))).size === inputs.length,
      "duplicate_input",
      422,
    );
    return { id: s.id, dependsOn, inputs };
  });
  const resolved = new Set<string>();
  while (resolved.size < steps.length) {
    const ready = edges.filter((e) => !resolved.has(e.id) && e.dependsOn.every((d) => resolved.has(d)));
    requireThat(ready.length, "dependency_cycle", 422);
    for (const e of ready) resolved.add(e.id);
  }
  return edges;
}

type PlanInput = z.output<typeof definition>;
type PlanStep = z.output<typeof step>;

/** Edits keep omitted specs bound to their exact original seats. Reusing an
 * alias after a rebind is not permission to give someone else the work. */
function expand(host: Host, previous: Work, edges: Edge[], input: PlanInput) {
  requireThat(!input.objective || input.objective === previous.objective, "edit_preserves_objective", 422);
  const updates = new Map(input.steps.map((s) => [s.id, s]));
  const remove = new Set(input.remove);
  requireThat(updates.size === input.steps.length, "duplicate_step", 422);
  requireThat(updates.size || remove.size, "empty_plan_edit", 422);
  requireThat(
    remove.size === (input.remove?.length ?? 0) &&
      [...remove].every((id) => !updates.has(id) && previous.steps.some((s) => s.id === id)),
    "invalid_removal",
    422,
  );
  const next: PlanStep[] = [];
  for (const old of previous.steps) {
    if (remove.has(old.id)) continue;
    const changed = updates.get(old.id);
    if (changed) {
      next.push(changed);
      updates.delete(old.id);
      continue;
    }
    requireThat(host.current(previous.roomId, old.assignee), "explicit_reassignment_required", 409);
    const dependency = edges.find((e) => e.id === old.id);
    next.push({
      ...stepSpec(old),
      dependsOn: dependency?.dependsOn,
      inputs: dependency?.inputs,
    });
  }
  return [...next, ...updates.values()];
}
// An in-flight retry or reassignment does not resolve a decision. Keep
// disputed originals in scope even across a second edit before that retry.
function preserveOpenReviews(previous: Work, steps: PlanStep[], edges: Edge[]) {
  const reset = [...previous.history].reverse().find(r => r.objective !== previous.objective)?.revision ?? 0;
  const latest = new Map<string, Work["attempts"][number]>();
  for (const a of previous.attempts)
    if (a.revision > reset && (a.items || a.reviewGap || a.changeRequests)) latest.set(a.stepId, a);
  let gap = false;
  for (const a of latest.values()) {
    if (!a.reviewGap && (!a.changeRequests?.length || a.review?.overrideChanges)) continue;
    const prior = graph(previous).edges.find(e => e.id === a.stepId);
    if (!prior) continue;
    const next = edges.find(e => e.id === a.stepId);
    const decision = steps.find(s => s.id === a.stepId)?.requireInputReview;
    const subjects = markedSubjects(prior.inputs);
    const after = next && (markedSubjects(next.inputs) ?? next.inputs);
    for (const item of a.inputs.filter(isStepOutput)) {
      const was = subjects?.find(i => sameOutput(i, item));
      const now = after?.find(i => sameOutput(i, item));
      const preserved = now && (was?.review !== "quoted" || now.review === "quoted");
      if (a.reviewGap) {
        // Keep all bound evidence. New evidence cannot demote a subject.
        requireThat(decision && next?.inputs.some(i => sameOutput(i, item)) &&
          ((subjects && !was) || preserved), "review_incomplete", 409);
        gap = true;
      } else if (a.changeRequests?.some(i => i.ref === item.ref) &&
        steps.some(s => s.id === item.manifest?.producer?.stepId && s.produces.some(i => outputName(i) === item.name))) {
        requireThat(preserved && (!subjects || decision), "unresolved_change_request", 409);
      }
    }
  }
  return gap;
}

function compile(host: Host, actor: string, input: PlanInput, previous?: Work) {
  requireThat(!previous?.rule || previous.rule.module === "plan", "different_plan_owner", 409);
  const old = previous?.rule ? graph(previous).edges : [];
  const edit = input.mode === "edit";
  requireThat(!edit || previous, "work_required", 422);
  requireThat(edit || !input.remove, "remove_requires_edit", 422);
  const objective = edit ? previous!.objective : input.objective;
  requireThat(objective, "objective_required", 422);
  // Naming the subjects already requests a decision. Compile it into the
  // existing step contract rather than asking callers to repeat that intent.
  const requested = edit ? expand(host, previous!, old, input) : input.steps;
  const steps = requested.map(s => s.inputs && (s.reviewMode || markedSubjects(s.inputs)) ? { ...s, requireInputReview: true as const } : s);
  requireThat(steps.length > 0 && steps.length <= 24, "invalid_plan_size", 422);
  const edges = planEdges(steps);
  if (previous && actor !== "user" && !input.mode) {
    requireThat(
      objective === previous.objective && previous.steps.every((s) => edges.some((e) => e.id === s.id)),
      "Use mode edit with only the new or changed steps and omit objective. For an intentional full rewrite use mode replace; changing objective reruns every step.",
      422,
    );
  }
  let version = edges.some(e => markedSubjects(e.inputs)) ? planVersion.scopedReview
    : steps.some(s => s.requireInputReview) ? planVersion.inputReview : planVersion.standard;
  if (previous && objective === previous.objective && preserveOpenReviews(previous, steps, edges))
    version = Math.max(version, planVersion.reviewGap);
  // Older readers must not resume an assignment without its owner's selected feedback.
  if (previous?.rule?.version === planVersion.feedback) version = planVersion.feedback;
  if (input.project || previous?.project || steps.some(s => s.reviewMode || s.requiredResources))
    version = planVersion.bound;
  const dirty = new Set(
    edges
      .filter((e) => {
        const before = old.find((o) => o.id === e.id);
        return before ? JSON.stringify(before) !== JSON.stringify(e) : !!e.dependsOn.length;
      })
      .map((e) => e.id),
  );
  const prevGraph = previous?.rule ? graph(previous) : undefined;
  let autoDispatch: boolean;
  let autoDispatchSource: AutoDispatchSource;
  let autoDispatchPresetId: string | undefined;
  if (input.autoDispatch !== undefined) {
    autoDispatch = input.autoDispatch;
    autoDispatchSource = "explicit";
  } else if (prevGraph) {
    autoDispatch = prevGraph.autoDispatch;
    autoDispatchSource = prevGraph.autoDispatchSource ?? "explicit";
    autoDispatchPresetId = prevGraph.autoDispatchPresetId;
  } else {
    const fromRoom = host.roomAutoDefault(input.roomId, actor);
    autoDispatch = fromRoom;
    autoDispatchSource = fromRoom ? "room_default" : "explicit";
    autoDispatchPresetId = fromRoom ? host.activeRoomAutoPresetId(input.roomId) : undefined;
  }
  return {
    ...(input.title !== undefined ? { title: input.title } : {}),
    objective,
    specs: steps.map(({ inputs, dependsOn, ...spec }) => spec),
    completionPolicy: input.completionPolicy,
    explicitAutoDispatch: input.autoDispatch === true,
    rule: {
      module: "plan",
      version,
      data: {
        edges,
        autoDispatch,
        autoDispatchSource,
        ...(autoDispatchPresetId ? { autoDispatchPresetId } : {}),
      },
    },
    dirty,
  };
}

const planVersion = { standard: 1, inputReview: 2, reviewGap: 3, scopedReview: 4, feedback: 5, bound: 6 };
const rules: Rules = {
  versions: Object.values(planVersion),
  exactInputRefs: step => !!step.requireInputReview,
  automatic: (work) => graph(work).autoDispatch,
  changeRequests: { gapVersion: planVersion.reviewGap, feedbackVersion: planVersion.feedback },
  reassignable: true,
  resolve(work, step, valid) {
    const edge = graph(work).edges.find((e) => e.id === step.id);
    if (
      !edge ||
      !edge.dependsOn.every((d) => {
        const upstream = stepOf(work, d);
        return delivered(work, upstream) && valid(upstream);
      })
    )
      return;
    return edge.inputs.map((i) => {
      const item = active(work, stepOf(work, i.stepId))?.items?.find((p) => p.name === i.item);
      requireThat(item, "missing_input", 422);
      return item;
    });
  },
  inputs: (work, step) => graph(work).edges.find((e) => e.id === step.id)?.inputs ?? [],
  dependencies: (work, step) => graph(work).edges.find((e) => e.id === step.id)?.dependsOn ?? [],
  dependents(work, changed) {
    const dirty = new Set(changed);
    for (let n = -1; n !== dirty.size; ) {
      n = dirty.size;
      for (const e of graph(work).edges) if (e.dependsOn.some((d) => dirty.has(d))) dirty.add(e.id);
    }
    return dirty;
  },
};

export const plan: Plugin = {
  name: "plan",
  requires: ["work"],
  install(host) {
    const work = host.service<WorkService>("work")!;
    host.provide(rules);
    host.tool(
      "keelbay_plan_set",
      'For new dependent work provide objective and steps. To extend or amend existing work use mode edit, workId, expectedRevision and only the new or changed steps. Omit objective on edits. Preserve earlier steps by omitting them. Use exact @aliases including @. Never assign yourself. Use ASCII keys for id and produces, e.g. {id: "s1", title: "Calculate", assignee: "@member", effect: "local", produces: ["result"]}. For required originals use {name, kind} in produces. Bind each required output with inputs [{stepId, item}] where item is just the name. If definitions are separate, bind both the data and its definitions. For room attachments use sources [{messageId, revision, artifactId}], one per file. Bind shared results in sources. Set check on that input if needed. Use report for diagnosis or build_passed with testedVersion, checker and environment for a release. External or unknown effects need human review. requireReview gates the producer. For an explicit review of all inputs use requireInputReview: true. To review only some, mark those inputs and leave reference material unmarked. Use {stepId, item, review: "quoted"} when corrections must cite exact original text, or review: "target" without that requirement. Only use autoDispatch with this room\'s permission. Follow the returned guidance before ending your turn. ' + sharedInputGuide,
      definition,
      false,
      async (actor, input, _guard, origin) => {
        requireThat(!!input.workId === (input.expectedRevision !== undefined), "work_revision_required", 422);
        return work.define(actor, "plan_set", input, (previous) => compile(host, actor, input, previous), origin);
      },
      (actor) => host.canDelegate(actor),
      (schema) => schema.extend({ steps: stepList(step.omit({ approveResult: true }).extend({ effect: agentEffect })) }),
    );
  },
};
