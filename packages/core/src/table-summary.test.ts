import { expect, it } from "vitest";
import { summarizeTable } from "./table-summary.js";

const amount = { name: "amount", index: 1 };
const totals = (rows: string[][], by: number[] = []) => summarizeTable(rows, [amount], by);

it("uses decimal source text, retaining original row positions, scale and ties", () => {
  const rows = [["A", "-0.102"], ["B", "9007199254740993.10"], ["B", "9007199254740993.11"],
    ["A", "0.2"], ["B", "9007199254740993.110"], ["A", "+0.10"]];
  expect(totals(rows, [0])).toEqual([
    { key: ["A"], count: 3, values: [{ column: "amount", sum: "0.198",
      min: { value: "-0.102", row: 1, ties: 1 }, max: { value: "0.2", row: 4, ties: 1 } }] },
    { key: ["B"], count: 3, values: [{ column: "amount", sum: "27021597764222979.320",
      min: { value: "9007199254740993.10", row: 2, ties: 1 }, max: { value: "9007199254740993.11", row: 3, ties: 2 } }] },
  ]);
  expect(totals([["", "-1.10"], ["", " 1.1 "]])?.[0]?.values[0]?.sum).toBe("0.00");
  expect(totals([["", "-.5"], ["", "-0.2"]])?.[0]?.values[0]).toMatchObject({ invalid: 1 });
});

it("keeps exact composite keys distinct and counts a missing or invalid measure without partial arithmetic", () => {
  const rows = [["A,", "1", "B", "3"], ["A", "2", ",B", "3"], ["A", "0007", ",B", "4"],
    ["A", " ", ",B", "7"], ["A", "=1+2", ",B", "9"], ["A ", "3", ",B", "11"]];
  const groups = summarizeTable(rows, [amount, { name: "__proto__", index: 3 }], [0, 2])!;
  expect(groups.map(g => g.key)).toEqual([["A,", "B"], ["A", ",B"], ["A ", ",B"]]);
  expect(groups[1]!.values[0]).toEqual({ column: "amount", missing: 1, invalid: 2, firstMissing: 4, firstInvalid: 3 });
  expect(groups[1]!.values[1]).toMatchObject({ column: "__proto__", sum: "23" });
  expect(totals([])).toEqual([]);
});

it("does not coerce mixed units, ambiguous separators, exponent text, or oversized cells", () => {
  const rows = ["1,200", "25%", "1e5", "2元", "０", "0xA", "NaN", "Infinity", "9".repeat(65), "", "-0"].map(v => ["", v]);
  expect(totals(rows)?.[0]?.values).toEqual([{ column: "amount", missing: 1, invalid: 9, firstInvalid: 1, firstMissing: 10 }]);
  expect(totals(Array.from({ length: 33 }, (_, i) => [String(i), "1"]), [0])).toBeUndefined();
});

it("covers the entire selection with original positions, even beyond the first screen", () => {
  const rows = Array.from({ length: 1601 }, (_, i) => ["book", i === 1600 ? "11.23" : "7.25"]);
  const result = summarizeTable(rows, [amount], [], [20, 91, 1600])![0]!;
  expect(result).toEqual({ key: [], count: 3, values: [{ column: "amount", sum: "25.73",
    min: { value: "7.25", row: 21, ties: 2 }, max: { value: "11.23", row: 1601, ties: 1 } }] });
});

it("attaches selected raw labels from the first tied source row independently for each measure", () => {
  const rows = [
    ["wrong", "99", "skip", "11"], ["007", "1.20", " A ", "8"], ["", "+1.2", "B", "9"], ["010", "1.19", "C", "11"],
  ];
  const labels = [{ name: "__proto__", index: 0 }, { name: "region", index: 2 }];
  const [price, qty] = summarizeTable(rows, [amount, { name: "units", index: 3 }], [],
    [1, 2, 3], labels)![0]!.values;
  expect(price?.max).toEqual({ row: 2, value: "1.20", ties: 2, labels: [
    { column: "__proto__", value: "007" }, { column: "region", value: " A " },
  ] });
  expect(qty?.max?.labels).toEqual(price?.min?.labels);
  expect(qty?.max?.row).toBe(4);
  expect(summarizeTable(rows, [amount], [], [2], labels)![0]!.values[0]!.max?.labels?.[0]?.value).toBe("");
  expect(summarizeTable([["x", "", ""]], [amount], [], undefined, labels)![0]!.values[0]).toEqual({
    column: "amount", missing: 1, firstMissing: 1, invalid: 0,
  });
});
