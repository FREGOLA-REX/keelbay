import { it, expect } from "vitest";
import { type FieldFinding, changedScreen, review, fields } from "./fields.js";

const method = fields.parse({ checks: [{ field: "bytes", format: "integer" }, { field: "active", format: "boolean" }] });
const version = { kind: "skill", content: JSON.stringify({ verifier: method }) };
const check = (token: string) => review('{"active":false,"bytes":' + token + "}", method);

it("validates the decimal before rounding and keeps the safe range", () => {
  for (const token of ["-0", "9007199254740991", "-9007199254740991", "586200e-2", "12.500e1", "0e-400"])
    expect(check(token)).toEqual([]);
  for (const token of ["-9007199254740992", "9007199254740992", "1.1", "1e-400", "1e400", "2.00000000000000001", '"5"'])
    expect(check(token)).toEqual(["bytes: integer"]);
  expect(check("01")).toEqual(["invalid_json"]);
  expect(review("[]", method)).toEqual(["object_required"]);
});

it("requires a unique top-level member for each checked field, even if the last value looks valid", () => {
  const merged = String.raw`{"active":false,"bytes":"1","by\u0074es":2,"active":false}`;
  expect(review(merged, method)).toEqual(["bytes: duplicate", "active: duplicate"]);
  const good = '\uFEFF{"active":true,"meta":{"bytes":0,"bytes":1},"bytes":3,"info":1,"info":2}';
  expect(review(good, method)).toEqual([]);
  expect(review(merged)).toEqual([]);
  expect(changedScreen(version, [merged])).toBe(true);
  expect(changedScreen(version, [good, '{"bytes":9007199254740992}'])).toBe(false);
  expect(changedScreen(version, ['{"active":true,"bytes":1e-400}'])).toBe(true);
  expect(changedScreen({ kind: "playbook", content: "" }, [merged])).toBe(false);
  // A missing second field and an invalid last field were already flagged.
  expect(changedScreen(version, ['{"bytes":1e-400}', '{"active":true,"bytes":1,"bytes":false}'])).toBe(false);
});

it("returns bounded evidence only about failed, approved fields, without changing issue strings", () => {
  const rules = fields.parse({ checks: [
    { field: "digest", format: "sha256" }, { field: "bytes", format: "integer" },
    { field: "date", format: "date" }, { field: "paid", format: "boolean" },
  ] });
  for (const n of [0, 63, 65]) {
    const details: FieldFinding[] = [];
    const raw = JSON.stringify({ digest: "b".repeat(n), paid: ["private"], history: { date: "private" } });
    expect(review(raw, rules, details)).toEqual(["digest: sha256", "bytes: integer", "date: date", "paid: boolean"]);
    expect(details).toEqual([
      { field: "digest", format: "sha256", reason: "invalid_length", expectedLength: 64, actualLength: n },
      { field: "bytes", format: "integer", reason: "missing" },
      { field: "date", format: "date", reason: "missing" },
      { field: "paid", format: "boolean", reason: "wrong_type", actualType: "array" },
    ]);
  }
  const details: FieldFinding[] = [];
  const merged = String.raw`{"digest":"private","di\u0067est":"other","bytes":1.00000000000000001,"date":"2026-02-29","paid":false}`;
  review(merged, rules, details);
  expect(details).toEqual([
    { field: "digest", format: "sha256", reason: "duplicate" },
    { field: "bytes", format: "integer", reason: "rounded" },
    { field: "date", format: "date", reason: "invalid_format" },
  ]);
  for (const value of ["a".repeat(64), "A".repeat(64), "a".repeat(63) + "🌲", "a".repeat(62) + "🌲"]) {
    const flags: FieldFinding[] = [];
    const raw = JSON.stringify({ digest: value, bytes: 1, paid: true, date: "2024-02-29" });
    review(raw, rules, flags);
    expect(flags[0]?.reason).toBe(value === "a".repeat(64) ? undefined : [...value].length === 64 ? "invalid_format" : "invalid_length");
  }
});

it("behavioral skills without a mechanical verifier return [] instead of flagging prose as invalid_json", async () => {
  const { checkDraft } = await import("./format-suite.js");
  // Undefined verifier method must never call readFields(draft, new Set()) and flag non-JSON prose.
  expect(review("This is a plain-text prose analysis, not JSON.", undefined)).toEqual([]);
  const behavioralSkill = {
    id: "v_beh",
    kind: "skill" as const,
    content: JSON.stringify({
      kind: "skill",
      instructions: "Verify all numbers against source files.",
      applies: "Reconciliation tasks",
      excludes: "Greetings",
      rules: [{ id: "r1", principle: "Check every number", except: "None", verify: "Cross-check", stop: "Done" }],
      references: [],
    }),
  };
  expect(checkDraft("skill", "Plain prose team answer with verified totals.", behavioralSkill as any)).toEqual([]);
  // Mechanical verifier skill MUST still catch invalid JSON.
  const mechanicalSkill = {
    id: "v_mech",
    kind: "skill" as const,
    content: JSON.stringify({
      kind: "skill",
      instructions: "Emit JSON object.",
      applies: "JSON tasks",
      excludes: "Prose",
      rules: [{ id: "r1", principle: "JSON", except: "None", verify: "Parse", stop: "Done" }],
      references: [],
      verifier: method,
    }),
  };
  expect(checkDraft("skill", "Plain prose not JSON.", mechanicalSkill as any)).toEqual(["invalid_json"]);
});
