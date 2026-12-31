import {
  type Check,
  type CheckResult,
  type Evidence,
  type Requirement,
  type ReleasedSource,
  type Rules,
  type Step,
  type Verification,
  type Work,
  active,
  stepOf,
} from "./model.js";
import { digest, hashOf } from "./publications.js";
import { requireThat } from "./host.js";

// W24-DEFECT-05: Explicit runtime kind allowlist for validateCheck().
const VALID_CHECK_KINDS = new Set<string>(["readable", "report", "build_passed", "node_syntax", "sha256", "json"]);

export function validateCheck(c: Check | undefined) {
  if (!c) return;
  requireThat(typeof c.kind === "string" && VALID_CHECK_KINDS.has(c.kind), "invalid_check", 422);
  requireThat(c.kind === "sha256" ? !!c.expectedHash : !c.expectedHash, "invalid_hash_rule", 422);
  if (c.kind === "build_passed") requireThat(c.testedVersion && c.environment && c.checker, "pin_build_contract", 422);
  if (!["report", "build_passed"].includes(c.kind))
    requireThat(!c.testedVersion && !c.environment && !c.checker, "invalid_check", 422);
}

// W24-DEFECT-04: Include step.effect and step.sources in contractVersion() digest.
export const contractVersion = (s: Step, rules: Rules | undefined, w: Work) =>
  digest([
    s.requireInputReview ? "binding/input-review/v1" : "binding/v1",
    s.criteria ?? [],
    s.checks ?? [],
    rules?.inputs(w, s) ?? [],
    rules?.dependencies(w, s) ?? [],
    ...(s.effect ? [["effect", s.effect]] : []),
    ...(s.sources?.length ? [["sources", s.sources]] : []),
    ...(s.reviewMode ? [["reviewMode", s.reviewMode]] : []),
    ...(s.requireReview ? [["requireReview", true]] : []),
    ...(s.environment ? [["environment", s.environment]] : []),
    ...(s.requiredResources?.length ? [["requiredResources", s.requiredResources]] : []),
  ]);

function inspect(w: Work, item: Evidence, rule: Check): CheckResult {
  const result = (outcome: CheckResult["outcome"], reason: string): CheckResult => ({
    outcome,
    reason,
    version: "1",
    checker: "keelbay/" + rule.kind,
    environment: "local",
  });
  switch (rule.kind) {
    case "readable":
      return result("passed", "Immutable publication is available");
    case "json":
      if (item.kind !== "text") return result("unknown", "Requires a text publication");
      try {
        JSON.parse(item.text);
        return result("passed", "Text is valid JSON");
      } catch {
        return result("failed", "Invalid JSON");
      }
    case "sha256":
      return rule.expectedHash === hashOf(item)
        ? result("passed", "Digest matches")
        : result("failed", "Different content digest");
    case "node_syntax":
      return item.syntax ?? result("unknown", "No independent syntax check on this version");
    case "build_passed":
    case "report": {
      const r = item.report;
      if (!r) return result("unknown", "A structured report is required");
      if (
        (rule.testedVersion && r.testedVersion !== rule.testedVersion) ||
        (rule.environment && r.environment !== rule.environment) ||
        (rule.checker && r.checker !== rule.checker)
      )
        return result("failed", "Tested version, environment or checker differs");
      if (rule.kind === "report")
        return result("passed", "Report matches the diagnosis scope, irrespective of the build outcome");
      if (r.outcome !== "passed") return result(r.outcome, "Reported build outcome: " + r.outcome);
      if (!rule.testedVersion || !rule.environment || !rule.checker)
        return result("unknown", "Pin the required version, checker and environment");
      if (!w.attestations?.some((v) => v.actor === "user" && v.ref === item.ref && v.hash === hashOf(item)))
        return {
          ...result("unknown", "Owner must independently verify the passing log and the tested version"),
          needsAttestation: true,
        };
      return result("passed", "Matching passing report independently confirmed by the owner");
    }
    default:
      return result("failed", "Unsupported check kind: " + String((rule as { kind?: unknown }).kind));
  }
}

type Source = (step: Step, input: ReleasedSource) => Evidence | undefined;
export function checksFor(
  w: Work,
  s: Step,
  rules: Rules | undefined,
  terminal = false,
  resolve?: Source,
): Verification[] {
  const inputs: Requirement[] = terminal
    ? (s.checks ?? []).map((c) => ({ ...c, stepId: s.id }))
    : (rules?.inputs(w, s) ?? []);
  const results: Verification[] = [];
  const selected = inputs.map((input) => ({
    check: input.check,
    item: active(w, stepOf(w, input.stepId))?.items?.find((i) => i.name === input.item),
  }));
  if (!terminal)
    for (const source of s.sources ?? [])
      if ("releaseId" in source) selected.push({ check: source.check, item: resolve?.(s, source) });
  for (const input of selected) {
    const item = input.item;
    if (!item) continue;
    const ruleset: Check[] = [input.check ?? { kind: "readable" }];
    // A release cannot downgrade a failed build report to "readable".
    if (!terminal && s.effect !== "local" && item.report && input.check?.kind !== "build_passed")
      ruleset.push({ kind: "build_passed" });
    for (const rule of ruleset) {
      const contract = digest([terminal ? "accept" : "consume", s.id, s.revision, rule]);
      const result = inspect(w, item, rule);
      const id = digest([contract, item.ref, hashOf(item), result]);
      const previous = w.verifications?.find((v) => v.id === id);
      results.push(
        previous ?? {
          id,
          at: new Date().toISOString(),
          ref: item.ref,
          contentHash: hashOf(item),
          consumer: s.id,
          contract,
          rule,
          ...result,
        },
      );
    }
  }
  return results;
}

export function recordChecks(w: Work, rules: Rules | undefined, resolve: Source) {
  if (w.rule && !rules) return;
  for (const step of w.steps) {
    for (const v of [...checksFor(w, step, rules, false, resolve), ...checksFor(w, step, rules, true)]) {
      if (!w.verifications?.some((prev) => prev.id === v.id)) (w.verifications ??= []).push(v);
    }
  }
}
export function requiredSyntax(w: Work, s: Step, rules?: Rules) {
  const required = new Set<string>();
  for (const c of s.checks ?? []) if (c.check.kind === "node_syntax") required.add(c.item);
  for (const consumer of w.steps)
    for (const input of rules?.inputs(w, consumer) ?? [])
      if (input.stepId === s.id && input.check?.kind === "node_syntax") required.add(input.item);
  return required;
}
