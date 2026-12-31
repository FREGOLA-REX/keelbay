import { open, stat, type FileHandle } from "node:fs/promises";
import type { Stats } from "node:fs";

const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 1024 * 1024;

export type TranscriptFile = { readonly path: string; readonly handle: FileHandle; readonly initial: Stats };

/** Metadata, policy and observations for one operation share an open file
 * and its initial length. A normal append belongs to the next read. A path
 * replacement must invalidate this operation even if the old handle works. */
export async function withTranscriptFile<T>(
  source: string | TranscriptFile, read: (file: TranscriptFile) => Promise<T>,
): Promise<T> {
  if (typeof source !== "string") return read(source);
  const handle = await open(source, "r");
  try {
    const initial = await handle.stat();
    const result = await read({ path: source, handle, initial });
    const after = await stat(source);
    if (after.dev !== initial.dev || after.ino !== initial.ino || after.birthtimeMs !== initial.birthtimeMs ||
        after.size < initial.size || (after.size === initial.size && after.mtimeMs !== initial.mtimeMs))
      throw new Error("record_changed_during_read");
    return result;
  } finally {
    await handle.close();
  }
}

export async function readBlock(file: FileHandle, offset: number, length: number) {
  const buf = Buffer.allocUnsafe(length);
  let n = 0;
  while (n < length) {
    const { bytesRead } = await file.read(buf, n, length - n, offset + n);
    if (!bytesRead) throw new Error("record_changed_during_read");
    n += bytesRead;
  }
  return buf;
}

/**
 * Visit the transcript's last records newest first until `visit` returns true. Returns whether the
 * whole file was covered (a short file), so callers know if older records were left unread.
 */
export async function scanTail(source: string | TranscriptFile, visit: (record: Record<string, any>) => boolean): Promise<boolean> {
  return withTranscriptFile(source, async ({ handle, initial: { size } }) => {
    const start = Math.max(0, size - TAIL_BYTES);
    const buffer = await readBlock(handle, start, size - start);
    const lines = buffer.toString("utf8").split("\n");
    if (start > 0) lines.shift();
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (!lines[i]!.trim()) continue;
      let record: Record<string, any>;
      try {
        record = JSON.parse(lines[i]!);
      } catch {
        continue; // a torn last line while the CLI writes
      }
      if (visit(record)) break;
    }
    return start === 0;
  });
}

export async function readHead(source: string | TranscriptFile) {
  return withTranscriptFile(source, async ({ handle, initial: { mtimeMs, size } }) => {
    const buffer = await readBlock(handle, 0, Math.min(HEAD_BYTES, size));
    const text = buffer.toString("utf8");
    const lines = size > HEAD_BYTES ? text.split("\n").slice(0, -1) : text.split("\n");
    const records: Array<Record<string, any>> = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        records.push(JSON.parse(line));
      } catch {
        // a torn line at the head boundary; describe works with what parsed
      }
    }
    return { records, mtime: mtimeMs };
  });
}
