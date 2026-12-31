import { z } from "zod";
import { id, requireThat, text, type Host } from "../host.js";
import { fields } from "../format-verifier/fields.js";
import { sections } from "../format-verifier/sections.js";
import { requires, type AssetVersion } from "./asset-contract.js";

const block = z.strictObject({
  id: id.max(80), principle: text.max(1500), except: text.max(1000),
  verify: text.max(1500), stop: text.max(1000),
});
const reference = z.strictObject({ title: text.max(100), body: text.max(2048) });
const body = z.strictObject({
  instructions: text,
  applies: text.max(1024),
  excludes: text.max(1024),
  rules: z.array(block).min(1).max(24),
});
export const practice = z.discriminatedUnion("kind", [
  body.extend({
    kind: z.literal("skill"), references: z.array(reference).min(1).max(12),
    execution: z.array(id).max(8).optional(), verifier: fields.optional(),
  }),
  body.extend({ kind: z.literal("playbook"), verifier: sections.optional() }),
]);
export type Practice = z.output<typeof practice>;
const limits = { playbook: 12 * 1024, skill: 32 * 1024 };

export function encodePractice(host: Host, method: Practice, recipients: string[]) {
  requireThat(new Set(method.rules.map(r => r.id)).size === method.rules.length, "duplicate_rule", 422);
  if (method.kind === "skill") {
    if (method.verifier)
      requireThat(
      new Set(method.verifier.checks.map(c => c.field)).size === method.verifier.checks.length, "duplicate_field", 422);
    for (const tool of method.execution ?? [])
      requireThat(recipients.every(id => host.toolNames(id,[tool]).includes(tool)),
        "execution_not_authorized", 403);
  }
  else if (method.verifier) {
    const names = method.verifier.sections.map(s => s.toLowerCase());
    requireThat(new Set(names).size === names.length, "duplicate_section", 422);
  }
  const content = JSON.stringify(method);
  requireThat(Buffer.byteLength(content) <= limits[method.kind], "method_size", 422);
  return content;
}

// An old format specification cannot be mistaken for instructions.
export function practiceOf(version: AssetVersion) {
  if (version.mode !== "individual" || !version.content) return;
  try {
    const parsed = practice.safeParse(JSON.parse(version.content));
    if (parsed.success && parsed.data.kind === version.kind) return parsed.data;
  } catch { return; }
}

const abstractMethodBody = z.strictObject({
  kind: z.literal("method"),
  applies: text.max(1024),
  excludes: text.max(1024),
  instructions: text.max(4096),
  requires,
});

/** Parse a Curator-studied cross-project abstract collaboration method (`kind: "method"`). */
export function abstractMethodOf(version: AssetVersion) {
  if (version.kind !== "method" || !version.content) return;
  try {
    const parsed = abstractMethodBody.safeParse(JSON.parse(version.content));
    if (parsed.success) return parsed.data;
  } catch { return; }
}

/**
 * RAQS §7.4 `R_B` host-enforced whole-package edit budget:
 * - 1st revision / shared consolidation: 12 edits
 * - 2nd revision: 6 edits
 * - 3rd+ revision: 3 edits
 */
export function editBudgetForRevision(revisionDepth: number, isConsolidation: boolean): number {
  if (isConsolidation || revisionDepth <= 1) return 12;
  if (revisionDepth === 2) return 6;
  return 3;
}

/**
 * Count deterministic net-addition rule + reference + metadata edits between two Practice packages.
 * Deleting or simplifying obsolete rules/references is FREE (only net additions, modifications, and
 * metadata field edits count against `editBudget`).
 */
export function computePackageEditDelta(baseline: Practice, candidate: Practice) {
  const baseRules = new Map(baseline.rules.map((r) => [r.id, r]));
  const candRules = new Map(candidate.rules.map((r) => [r.id, r]));
  const addedRules: string[] = [];
  const removedRules: string[] = [];
  const modifiedRules: string[] = [];

  for (const [ruleId, cand] of candRules) {
    const prev = baseRules.get(ruleId);
    if (!prev) {
      addedRules.push(ruleId);
    }
    else if (
      prev.principle !== cand.principle ||
      prev.except !== cand.except ||
      prev.verify !== cand.verify ||
      prev.stop !== cand.stop
    ) {
      modifiedRules.push(ruleId);
    }
  }
  for (const ruleId of baseRules.keys()) {
    if (!candRules.has(ruleId)) removedRules.push(ruleId);
  }

  let addedRefs = 0;
  let removedRefs = 0;
  let modifiedRefs = 0;
  if (baseline.kind === "skill" && candidate.kind === "skill") {
    const baseRefs = new Map(baseline.references.map((r) => [r.title, r.body]));
    const candRefs = new Map(candidate.references.map((r) => [r.title, r.body]));
    for (const [title, body] of candRefs) {
      const prev = baseRefs.get(title);
      if (prev === undefined) addedRefs++;
      else if (prev !== body) modifiedRefs++;
    }
    for (const title of baseRefs.keys()) {
      if (!candRefs.has(title)) removedRefs++;
    }
  }
  const netRuleAdditions = Math.max(0, addedRules.length - removedRules.length);
  const netRefAdditions = Math.max(0, addedRefs - removedRefs);
  const refEdits = netRefAdditions + modifiedRefs;
  let metaEdits = 0;
  if (baseline.instructions !== candidate.instructions) metaEdits++;
  if (baseline.applies !== candidate.applies) metaEdits++;
  if (baseline.excludes !== candidate.excludes) metaEdits++;
  if (
    baseline.kind === candidate.kind &&
    JSON.stringify((baseline as { verifier?: unknown }).verifier) !==
      JSON.stringify((candidate as { verifier?: unknown }).verifier)
  ) {
    metaEdits++;
  }
  const delta = netRuleAdditions + modifiedRules.length + refEdits + metaEdits;
  return { delta, addedRules, removedRules, modifiedRules, refEdits, metaEdits, netRuleAdditions, netRefAdditions };
}
