import { expect, it } from "vitest";
import { selectTableRows } from "./table-filter.js";
import { summarizeTable } from "./table-summary.js";

it("filters raw text by alternatives within a column and an intersection across columns", () => {
  const rows = [["A", "001"], ["a", "001"], ["A", "1"], ["A ", "002"], ["A", "002"], ["甲", "001"]];
  const exact = { index: 0, values: ["A", "甲"] };
  const prefix = { index: 1, match: "prefix" as const, values: ["00", "001"] };
  expect(selectTableRows(rows, [exact, prefix])).toEqual([0, 4, 5]);
  expect(selectTableRows(rows, [prefix, exact])).toEqual([0, 4, 5]);
  expect(selectTableRows(rows, [{ index: 0, values: ["A "] }])).toEqual([3]);
  expect(selectTableRows(rows, [{ index: 0, values: ["Ａ"] }])).toEqual([]);
  expect(selectTableRows([[""], [" "], ["\n"]], [{ index: 0, values: ["", "\n"] }])).toEqual([0, 2]);
});

it("keeps source row identities, extreme labels and exceptions after filtering", () => {
  const rows = [["hold", ""], ["X1", "4.50"], ["hold", "n/a"], ["X2", "4.5"], ["Z", ""]];
  const sum = (values: string[]) => summarizeTable(rows, [{ index: 1, name: "cost" }], [],
    selectTableRows(rows, [{ index: 0, match: "prefix", values }]), [{ index: 0, name: "id" }]);
  expect(sum(["X"])).toMatchObject([{ count: 2, values: [{ sum: "9.00",
    max: { row: 2, ties: 2, labels: [{ column: "id", value: "X1" }] } }] }]);
  expect(sum(["X", "Z"])).toEqual([{ key: [], count: 3, values: [
    { column: "cost", invalid: 0, missing: 1, firstMissing: 5, firstInvalid: undefined },
  ] }]);
  expect(sum(["none"])).toEqual([]);
});
