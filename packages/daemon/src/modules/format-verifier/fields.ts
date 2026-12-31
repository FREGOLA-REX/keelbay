import { documentText, jsonMembers, sameDecimal } from "@keelbay/core";
import { z } from "zod";

const fieldName = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const field = z.string().regex(fieldName);
const formats = ["required", "money", "integer", "nonempty", "boolean", "date", "sha256"] as const;
export const fields = z.strictObject({
  checks: z
    .array(
      z.strictObject({
        field,
        format: z.enum(formats),
      }),
    )
    .min(1)
    .max(12),
});
type FieldsContract = z.infer<typeof fields>;

type Rule = FieldsContract["checks"][number];
type Fields = { values: Record<string, unknown>; repeated: Set<string>; rounded: Set<string> };

/** Analyze approved fields only. Nested records and quoted strings may
 * contain identical names and are not part of a root-field contract. */
export function readFields(draft: string, selected?: Set<string>) {
  const raw = documentText(draft);
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return "invalid_json";
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return "object_required";
  const values = doc as Record<string, unknown>;
  const seen = new Set<string>(), repeated = new Set<string>(), rounded = new Set<string>();
  const number = /[-+0-9.eE]+/y;
  if (selected?.size === 0) return { values, repeated, rounded };
  jsonMembers(raw, (key, offset) => {
    if (selected ? !selected.has(key) : !fieldName.test(key)) return;
    if (seen.has(key)) {
      repeated.add(key);
      return;
    }
    seen.add(key);
    const value = values[key];
    if (typeof value === "number" && Number.isSafeInteger(value)) {
      number.lastIndex = offset;
      const token = number.exec(raw)?.[0];
      if (token && !sameDecimal(token, value)) rounded.add(key);
    }
  });
  return { values, repeated, rounded };
}
// The content identity is independent of the checks approved today.
// Keep only distinctions that any supported field rule can observe.
export function fieldContrast(draft: string) {
  const doc = readFields(draft);
  if (typeof doc === "string") return;
  const repeated = [...doc.repeated].sort();
  const rounded = [...doc.rounded].filter(key => !doc.repeated.has(key)).sort();
  if (repeated.length || rounded.length) return { repeated, rounded };
}

// A rule may distinguish fewer inputs than the underlying original. This
// projection is used only for duplicate detection within one evaluation.
export function checkedContrast(contrast: NonNullable<ReturnType<typeof fieldContrast>>, method: FieldsContract) {
  const repeated = contrast.repeated.filter(key => method.checks.some(r => r.field === key));
  const rounded = contrast.rounded.filter(key => method.checks.some(r => r.field === key && r.format === "integer"));
  if (repeated.length || rounded.length) return { repeated, rounded };
}

function validValue(doc: Fields, { field, format }: Rule) {
  return Object.hasOwn(doc.values, field) && validate(doc.values[field], format);
}

export type FieldFinding = Rule & {
  reason: "missing" | "duplicate" | "rounded" | "wrong_type" | "invalid_format" | "invalid_length";
  actualType?: string;
  expectedLength?: number;
  actualLength?: number;
};

// A finding describes only a configured root field. Never return the value,
// a source excerpt or the surviving value of a duplicate key.
function issue(doc: Fields, rule: Rule, explain = false): FieldFinding | undefined {
  const { field, format } = rule;
  if (doc.repeated.has(field)) return { ...rule, reason: "duplicate" };
  if (!Object.hasOwn(doc.values, field)) return { ...rule, reason: "missing" };
  if (format === "integer" && doc.rounded.has(field)) return { ...rule, reason: "rounded" };
  const value = doc.values[field];
  if (validate(value, format)) return;
  if (!explain) return { ...rule, reason: "invalid_format" };
  const actualType = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  const expected = format === "integer" ? "number" : format === "boolean" ? "boolean" : "string";
  if (format !== "required" && actualType !== expected) return { ...rule, reason: "wrong_type", actualType };
  if (format === "sha256" && typeof value === "string") {
    let actualLength = 0;
    for (const _ of value) actualLength++;
    if (actualLength !== SHA256_LENGTH)
      return { ...rule, reason: "invalid_length", actualLength, expectedLength: SHA256_LENGTH };
  }
  return { ...rule, reason: "invalid_format" };
}

const SHA256_LENGTH = 64;
function validate(value: unknown, format: Rule["format"]) {
  switch (format) {
    case "required":
      return value != null;
    case "money":
      return typeof value === "string" && /^-?(0|[1-9]\d*)\.\d{2}$/.test(value);
    case "integer":
      return Number.isSafeInteger(value);
    case "nonempty":
      return typeof value === "string" && !!value.trim();
    case "boolean":
      return typeof value === "boolean";
    case "sha256":
      return typeof value === "string" && value.length === SHA256_LENGTH && /^[a-f0-9]+$/.test(value);
    case "date":
      return (
        typeof value === "string" &&
        /^\d{4}-\d\d-\d\d$/.test(value) &&
        Number.isFinite(Date.parse(value)) &&
        new Date(value).toISOString().slice(0, 10) === value
      );
  }
}

export function review(draft: string, method?: FieldsContract, details?: FieldFinding[]) {
  if (!method) return [];
  const rules = method.checks;
  const doc = readFields(draft, new Set(rules.map(r => r.field)));
  if (typeof doc === "string") return [doc];
  const issues: string[] = [];
  for (const rule of rules) {
    const finding = issue(doc, rule, !!details);
    if (!finding) continue;
    details?.push(finding);
    // Preserve the published issue strings for existing clients.
    issues.push(rule.field + ": " + (finding.reason === "duplicate" ? "duplicate" : rule.format));
  }
  return issues;
}

// Only for the counterfactual on a recorded pre-upgrade comparison.
// Share the value validator with live checks but apply no new source flags.
export function legacyFlag(draft: string, method: FieldsContract) {
  const doc = readFields(draft, new Set());
  return typeof doc === "string" || method.checks.some(rule => !validValue(doc, rule));
}

// Old checks saw the last decoded value of each key. The stricter screen
// can only add failures. A new reason for an existing rejection does not
// change the decision, even if another field was the one that failed.
export function changedScreen(method: { kind: string; content: string }, drafts: string[]) {
  if (method.kind !== "skill") return false;
  const verifier = method.content && JSON.parse(method.content).verifier;
  const rules = verifier ? fields.parse(verifier).checks : undefined;
  const selected = rules && new Set(rules.map(r => r.field));
  return drafts.some(draft => {
    const doc = readFields(draft, selected);
    if (typeof doc === "string" || (!doc.repeated.size && !doc.rounded.size)) return false;
    // A pre-upgrade erasure leaves no proof about which fields mattered.
    if (!rules) return true;
    return rules.every(rule => validValue(doc, rule)) && rules.some(rule => issue(doc, rule));
  });
}
