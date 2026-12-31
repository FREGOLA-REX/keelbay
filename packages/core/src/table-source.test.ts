import { expect, it } from "vitest";
import { embeddedTables, MAX_TABLE_BLOCKS } from "./table-source.js";

it("keeps the order, quoting and line endings of closed labelled blocks only", () => {
  const examples = [
    "\uFEFF~~~~md\r\n~~~csv\r\nprivate\r\n~~~\r\n~~~~",
    "  ```CSV\r\na,b\r\n1,\"first\r\nlast\"\r\n  ````",
    "~~~~tsv\na\tb\n~~~\n~~~~ comment\n~~~~",
    "    ~~~csv\nindented",
    "```tsv\nunfinished",
  ];
  expect(embeddedTables(examples.join("\n")).blocks).toEqual([
    { format: "csv", text: 'a,b\r\n1,"first\r\nlast"\r\n' },
    { format: "tsv", text: "a\tb\n~~~\n~~~~ comment\n" },
  ]);
  expect(embeddedTables("~~~csv\n~~~\n~~~tsv\nx\n~~~").blocks).toEqual([
    { format: "csv", text: "" }, { format: "tsv", text: "x\n" },
  ]);
  const block = "~~~csv\nx,y\n~~~\n";
  expect(embeddedTables(block.repeat(MAX_TABLE_BLOCKS)).truncated).toBe(false);
  const limited = embeddedTables(block.repeat(MAX_TABLE_BLOCKS + 1));
  expect(limited.blocks).toHaveLength(MAX_TABLE_BLOCKS);
  expect(limited.truncated).toBe(true);
});
