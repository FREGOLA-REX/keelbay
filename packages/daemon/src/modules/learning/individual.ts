import { z } from "zod";
import { id, requireThat, text, type Plugin } from "../host.js";
import { type AssetVersion, type Source, proposal, recallQuery, versionPin } from "./asset-contract.js";
import { Registry } from "./registry.js";
import { Evaluation, evaluateSchema, individualSample as parse } from "./evaluation.js";
import { formatSuite, materialOf } from "../format-verifier/format-suite.js";
import { registerFormatReview, verifierService } from "../format-verifier/review.js";
import { practice, encodePractice, practiceOf, type Practice } from "./practice.js";
import { GUIDANCE_YIELD_RULE } from "./replay-verdict.js";
import { fingerprint } from "../catalog.js";

export type IndividualChecks = ReturnType<typeof verifierService> & {
  replay: Pick<Evaluation, "proof" | "recheck" | "latest">;
  independent: (v: AssetVersion) => (source: Source, answers: string[], holdout: boolean) => boolean;
};

export const individual: Plugin = {
  name: "individual",
  requires: ["learning"],
  install(host) {
    const registry = host.service<Registry>("learning")!;
    registerPracticeChanges(registry);
    const releaseOutputs = registry.outputs.register();
    registerFormatReview(host, registry);
    const evaluator = new Evaluation(registry, formatSuite(host));
    const release = evaluator.register((v) => {
      const method = practiceOf(v);
      if (!method) return false;
      if (v.reversal) {
        const previous = v.baseline && registry.version(v.baseline);
        return (
          !!previous &&
          registry.intrinsic(previous) &&
          fingerprint(practiceOf(previous)?.verifier ?? null) === fingerprint(method.verifier ?? null)
        );
      }
      if (v.study) {
        if (registry.curator.replay.qualified(v)) return true;
        const teamPeer = registry.partner(v);
        if (teamPeer && teamPeer.study === v.study && teamPeer.reviewCheck === v.id) {
          return registry.curator.replay.qualified(teamPeer);
        }
        return false;
      }
      return method.verifier ? undefined : true;
    });
    host.provide({
      ...verifierService(registry),
      replay: evaluator,
      independent: (v) => {
        const rootOf = (s: Source) => (s.record.messageId ? host.sourceMessage(s.record.messageId)?.traceId : s.origin);
        const hash = (value: string) => fingerprint(materialOf(value));
        const draftOf = (s: Source) => {
          try {
            return parse(s).draft;
          } catch {
            return s.record.text;
          }
        };
        const examples = evaluator.cases(v.id);
        const roots = new Set(examples.map((c) => c.root)),
          drafts = new Set(examples.map((c) => c.material));
        const training = v.grants.map((g) => registry.source(g));
        const trainingRoots = new Set(training.map(rootOf)),
          trainingDrafts = new Set(training.map((s) => hash(draftOf(s))));
        return (source, answers, holdout) => {
          const root = rootOf(source);
          if (!root || roots.has(root) || (holdout && trainingRoots.has(root))) return false;
          return [draftOf(source), ...answers]
            .map(hash)
            .every((key) => !drafts.has(key) && (!holdout || !trainingDrafts.has(key)));
        };
      },
    } satisfies IndividualChecks);
    host.tool(
      "keelbay_individual_propose",
      "Submit an owner-authored Playbook or Skill. Optional format checks are independent of business approval. No tool permissions change.",
      proposal.extend({ method: practice, labels: evaluateSchema.shape.labels }),
      false,
      (_, i) => {
        requireThat(registry.runtime.enabled("individual"), "capability_disabled");
        if (i.labels) evaluator.training(i.grants, i.labels);
        const content = encodePractice(host, i.method, i.grants.map((g) => registry.source(g).actor));
        const v = host.store.command(host.bus, (tx) =>
          registry.propose(tx, "individual", i, i.method.kind, content, { trainingLabels: i.labels }),
        );
        return registry.describe(v);
      },
      (actor) => actor === "user",
    );
    host.tool(
      "keelbay_individual_assets",
      `Find evaluated Skills and Playbooks. Use cursor to continue, or version and an empty query for all original refs. Include workId and attemptId to use these versions in a submission. ${GUIDANCE_YIELD_RULE}`,
      recallQuery.extend({
        offset: z.int().min(0).optional().describe("UTF-16 continuation offset for paginated Skill and Playbook bodies."),
      }),
      true,
      (actor, i, _guard, origin) => registry.recall.lookup("individual", actor, i, origin),
      (a) => a !== "user" && registry.runtime.enabled("individual"),
    );
    host.supplement((scope, limit) => registry.recall.automatic("individual", scope, limit));
    return () => {
      releaseOutputs();
      release();
    };
  },
};


const takeBackSchema = versionPin.extend({ introduced: id, ruleId: id, reason: text });
function practiceDiff(before: Practice | undefined, after: Practice) {
  const first = new Map(before?.rules.map(rule => [rule.id, rule]));
  const last = new Map(after.rules.map(rule => [rule.id, rule]));
  return [...new Set([...first.keys(), ...last.keys()])].flatMap(id => {
    const prior = first.get(id);
    const next = last.get(id);
    if (fingerprint(prior ?? null) === fingerprint(next ?? null)) return [];
    return [{ id, before: prior, after: next }];
  });
}

// Revert only a rule which still has exactly the edition introduced by the
// selected change. A later edit of that rule needs a new reviewed proposal.
function takeBack(r: Registry, input: z.output<typeof takeBackSchema>) {
  const current = r.pinned(input);
  requireThat(r.usable(current) && !r.partner(current), "standalone_current_required");
  const method = practiceOf(current);
  requireThat(method, "practice_required");
  const target = input.ruleId;
  const present = method.rules.find(rule => rule.id === target);
  const path = new Set<string>();
  let cursor: AssetVersion | undefined = current;
  while (cursor && cursor.id !== input.introduced) {
    requireThat(!path.has(cursor.id), "invalid_history");
    path.add(cursor.id);
    const previous: AssetVersion | undefined = cursor.baseline ? r.version(cursor.baseline) : undefined;
    const practice = previous && practiceOf(previous);
    requireThat(practice && fingerprint(practice.rules.find(rule => rule.id === target) ?? null) ===
      fingerprint(present ?? null), "rule_changed");
    cursor = previous;
  }
  requireThat(cursor?.assetId === current.assetId, "unknown_change");
  const base = cursor.baseline ? r.version(cursor.baseline) : undefined;
  const original = base && practiceOf(base);
  requireThat(!base || original && r.supported(base) && ["current", "retired"].includes(r.status(base)),
    "original_rule_unavailable");
  const change = practiceDiff(original, practiceOf(cursor)!).find(d => d.id === target);
  requireThat(change, "unchanged_rule");
  const rules = method.rules.filter(rule => rule.id !== target);
  if (change.before) {
    const at = (present ? method : original!).rules.findIndex(rule => rule.id === target);
    rules.splice(at, 0, change.before);
  }
  if (!rules.length) {
    requireThat(cursor.id === current.id && !base, "manual_revision_required");
    return r.decide({ assetId: current.assetId, version: current.id, hash: current.hash,
      expectedRevision: input.expectedRevision, action: "withdraw", reason: input.reason });
  }
  const dependencies = change.before && base ? [current, base] : [current];
  const grants = [...new Set(dependencies.flatMap(v => r.liveGrants(v)))];
  const parents = [...new Set(dependencies.flatMap(v => v.parents))];
  requireThat(parents.length <= 8 && grants.length <= 32, "too_many_dependencies");
  const expiry = dependencies.flatMap(v => v.expiresAt ? [v.expiresAt] : [])
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  const content = encodePractice(r.host, { ...method, rules }, current.readers.map(t => t.id));
  return r.host.store.command(r.host.bus, tx => {
    const successor = r.propose(tx, "individual", {
      grants, parents, scope: current.scope, topic: current.topic, assetId: current.assetId,
      expectedRevision: input.expectedRevision, expiresAt: expiry,
    }, current.kind, content, { reversal: { version: input.introduced, ruleId: target } });
    r.activate(tx, successor, input.reason);
    return r.describe(successor);
  });
}

function registerPracticeChanges(r: Registry) {
  const owner = (actor: string) => actor === "user";
  r.host.tool("keelbay_take_back", "Withdraw exactly one identified rule change, preserving all later unrelated edits.",
    takeBackSchema, false, (_, input) => takeBack(r, input), owner);
  r.host.tool("keelbay_practice_history", "Inspect reversible rule changes for a current practice without opening revoked content.",
    versionPin, true, (_, input) => {
      const current = r.pinned(input);
      requireThat(r.usable(current) && practiceOf(current), "practice_required");
      const revisions = [];
      for (let v: AssetVersion | undefined = current; v;) {
        const body = practiceOf(v);
        if (!body || !r.supported(v) || !["current", "retired"].includes(r.status(v))) break;
        const previous: AssetVersion | undefined = v.baseline ? r.version(v.baseline) : undefined;
        if (previous && (!r.supported(previous) || !["current", "retired"].includes(r.status(previous)))) break;
        revisions.push({
          version: v.id,
          at: v.createdAt,
          changes: practiceDiff(previous && practiceOf(previous), body),
        });
        v = previous;
      }
      return revisions;
    }, owner);
}
