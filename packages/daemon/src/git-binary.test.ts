import { deflateSync } from "node:zlib";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { verifyBinary } from "./modules/git-binary.js";

it("checks the complete literal, including Git's object header for either hash family", async () => {
  const blob = Buffer.from([0, 1, 2, 3]);
  const stream = deflateSync(blob);
  for (const algorithm of ["sha1", "sha256"]) {
    const id = createHash(algorithm).update("blob 4\0").update(blob).digest("hex");
    expect(await verifyBinary(stream, blob.length, id)).toBe(true);
    expect(await verifyBinary(Buffer.concat([stream, stream]), blob.length, id)).toBe(false);
    expect(await verifyBinary(stream, blob.length, "0".repeat(id.length))).toBe(false);
  }
});

it("validates delta lengths and copy bounds independently of the target repository", async () => {
  const check = (bytes: number[]) => verifyBinary(deflateSync(Buffer.from(bytes)), bytes.length);
  // Copy six of seven bytes from offset zero, then append a literal byte.
  expect(await check([7, 7, 0x90, 6, 1, 10])).toBe(true);
  // Copy with the implicit 64 KiB length and a multi-byte source offset.
  expect(await check([0x80, 0x82, 4, 0x80, 0x80, 4, 0x82, 1])).toBe(true);
  for (const bytes of [
    [7, 7, 0], [7, 7, 7, 1, 2], [7, 7, 0x91, 2, 7], [7, 7, 0x91, 0],
    [7, 8, 0x90, 6, 1, 10], [7, 5, 0x90, 6], [7, 0x80], [...Array(11).fill(255), 7, 1, 1],
  ]) expect(await check(bytes)).toBe(false);
});
