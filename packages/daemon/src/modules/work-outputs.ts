import { requireThat } from "./host.js";
import type { Check, Evidence, StepSpec, Work } from "./model.js";
import { validateCheck } from "./verifier.js";

// A consumer may bind this same item, but owner decisions read against
// its issuing attempt. Callers check access and version eligibility.
export function issuedOutput(w: Work, ref: string) {
  for (const attempt of w.attempts) {
    const item = attempt.items?.find(i => i.ref === ref);
    if (item) return { attempt, item };
  }
}

type Outputs = StepSpec["produces"];

export const outputName = (item: Outputs[number]) => typeof item === "string" ? item : item.name;
export const requiresUpload = (outputs: Outputs) => outputs.some(item => typeof item !== "string");

// The producer and its consumers must agree on a possible representation.
// A JSON check currently evaluates inline text and a report has its own schema.
export function validateOutputCheck(outputs: Outputs, { item, check }: { item: string; check?: Check }) {
  const output = outputs.find(candidate => outputName(candidate) === item);
  requireThat(output, "unknown_output", 422);
  validateCheck(check);
  if (typeof output !== "string" && check)
    requireThat(
      check.kind === "readable" || check.kind === "sha256" || (check.kind === "node_syntax" && output.kind === "file"),
      "incompatible_output_check",
      422,
    );
}

export function validateOutputs({ produces, checks }: StepSpec) {
  requireThat(new Set(produces.map(outputName)).size === produces.length, "duplicate_output", 422);
  for (const condition of checks ?? []) validateOutputCheck(produces, condition);
}

// Check prepared evidence after the version and authorized actor have been
// revalidated. Publications alone owns the bytes, hash and Git manifest.
export function requireOutputs(outputs: Outputs, items: Evidence[]) {
  const named = new Map(items.map(item => [item.name, item]));
  requireThat(
    named.size === items.length && named.size === outputs.length && outputs.every(o => named.has(outputName(o))),
    "missing_output",
    422,
  );
  for (const output of outputs) {
    if (typeof output === "string") continue;
    const item = named.get(output.name)!;
    requireThat(
      item.file && (output.kind === "file" || item.kind === "patch"),
      output.kind + "_original_required: " + output.name,
      422,
    );
  }
}
