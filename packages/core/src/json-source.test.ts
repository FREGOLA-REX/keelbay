import { describe, expect, it } from "vitest";
import { jsonMembers, sameDecimal } from "./json-source.js";

describe("JSON source and decoded values", () => {
  it("counts all occurrences, visiting only root fields with the original value offsets", () => {
    const text = String.raw`{ "n" : 1,
      "items":[{"n":0,"n":2}, {"n":3}],
      "note":"} ] \"n\":4 \\\" : {",
      "\u006e" : 5, "end\\":6, "":"", "__proto__" : null
    }`;
    expect(JSON.parse(text).n).toBe(5);
    const visits: [string, string][] = [];
    expect(jsonMembers(text, (k, i) => visits.push([k, text[i]!]))).toBe(10);
    expect(visits).toEqual([
      ["n", "1"], ["items", "["], ["note", '"'], ["n", "5"], ["end\\", "6"], ["", '"'], ["__proto__", "n"],
    ]);
  });
  it("does not recurse into a long series of nested arrays", () => {
    const raw = '{"a":' + "[".repeat(50000) + '{"x":"a:b"}' + "]".repeat(50000) + ',"a":1}';
    const root: string[] = [];
    expect(jsonMembers(raw, k => root.push(k))).toBe(3);
    expect(root).toEqual(["a", "a"]);
  });
  it("preserves equivalent exponents and flags decimal changes even inside the safe integer range", () => {
    for (const value of ["-0", "0.00e-200", "+.125", "1.23e-7", "-4200000.00e-5", "2.5e21",
      "1" + "0".repeat(3000) + "e-3000", "0e" + "9".repeat(4096)])
      expect(sameDecimal(value, Number(value)), value).toBe(true);
    for (const value of ["1e-400", "-1e-400", "2e400", "5862.0000000000000001",
      "0.123456789012345678901", "-9007199254740990.9", "9007199254740993", "1000000000000000001e-18"])
      expect(sameDecimal(value, Number(value)), value).toBe(false);
  });
});
