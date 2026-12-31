import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { createInflate } from "node:zlib";

// Validate the Git pack delta instruction stream without opening the sender's
// repository or allocating the claimed target. Applying it still needs a base.
async function validDelta(data: Uint8Array) {
  let pos = 0;
  function length() {
    let value = 0;
    for (let scale = 1; pos < data.length && Number.isSafeInteger(scale); scale *= 128) {
      const byte = data[pos++]!;
      value += (byte & 127) * scale;
      if (byte < 128) return Number.isSafeInteger(value) ? value : undefined;
    }
  }
  const source = length();
  let remaining = length();
  if (source === undefined || remaining === undefined || pos === data.length) return false;
  let checkpoint = pos;
  while (pos < data.length) {
    if (pos - checkpoint >= 65536) {
      await setImmediate();
      checkpoint = pos;
    }
    const op = data[pos++]!;
    if (!op) return false;
    if (op < 128) {
      if (pos + op > data.length) return false;
      pos += op;
      remaining -= op;
    } else {
      // Bits 0..3 select little-endian offset bytes and 4..6 select size bytes.
      let offset = 0, count = 0;
      for (let i = 0; i < 7; i++) {
        if (!(op & (1 << i))) continue;
        if (pos >= data.length) return false;
        const part = data[pos++]! * 256 ** (i % 4);
        if (i < 4) offset += part;
        else count += part;
      }
      if (!count) count = 65536;
      if (offset + count > source) return false;
      remaining -= count;
    }
    if (remaining < 0) return false;
  }
  return remaining === 0;
}

// The caller budgets the declared expansion across the entire submission.
// Stream literals through Git's blob hash. Retain only bounded instructions.
export async function verifyBinary(compressed: Uint8Array, expected: number, literalId?: string) {
  const absent = literalId !== undefined && /^0+$/.test(literalId);
  if (absent && expected !== 0) return false;
  const hash = literalId && !absent
    ? createHash(literalId.length === 40 ? "sha1" : "sha256").update(`blob ${expected}\0`)
    : undefined;
  const delta = literalId === undefined ? new Uint8Array(expected) : undefined;
  const stream = createInflate();
  let size = 0;
  try {
    stream.end(compressed);
    for await (const chunk of stream) {
      if (size + chunk.length > expected) return false;
      hash?.update(chunk);
      delta?.set(chunk, size);
      size += chunk.length;
    }
    if (size !== expected || stream.bytesWritten !== compressed.length) return false;
    return delta ? validDelta(delta) : absent || hash?.digest("hex") === literalId;
  } catch {
    return false;
  }
}
