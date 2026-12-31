import { expect, it, vi } from "vitest";
import type { ContextSnapshot } from "../context.js";
import { ContextSnapshots } from "./context-snapshots.js";

const value = (query: string): ContextSnapshot => ({
  query,
  byteSize: Buffer.byteLength(query),
  hash: "example",
  revisions: { message: 1 },
  dropped: [],
  overflow: false,
  layers: [],
});

it("evicts the least recent body under both entry and UTF-8 byte limits while keeping cold keys readable", () => {
  const read = vi.fn((id: string) => value(id));
  const index = new ContextSnapshots(read, { entries: 2, bytes: 5 });
  for (const key of ["a", "b", "c", "元", "退款"]) index.restore(key);
  expect(index.size).toBe(5);
  for (const key of ["a", "b", "a", "c", "b", "元", "退款", "退款"]) expect(index.get(key)).toEqual(value(key));
  expect(read.mock.calls.flat()).toEqual(["a", "b", "c", "b", "元", "退款", "退款"]);
  expect([...index.values()].map((item) => item.query)).toEqual(["a", "b", "c", "元", "退款"]);
  const capped = new ContextSnapshots(read, { entries: 8, bytes: 4 });
  for (const key of ["ab", "元"]) capped.restore(key);
  read.mockClear();
  for (const key of ["ab", "元", "ab"]) expect(capped.get(key)).toEqual(value(key));
  expect(read.mock.calls.flat()).toEqual(["ab", "元", "ab"]);
});
