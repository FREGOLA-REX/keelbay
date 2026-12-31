import { createHash } from "node:crypto";
import { readBlock, withTranscriptFile, type TranscriptFile } from "./transcript-file.js";
import type { FileHandle } from "node:fs/promises";
import type { NativeCursor, HistoryPage, NativeObservation } from "@keelbay/core";
import type { TranscriptDialect } from "./transcripts.js";

const PAGE_BYTES = 192 * 1024,
  PAGE_LINES = 256,
  MAX_LINE = 8 * 1024 * 1024,
  ANCHOR = 512;
// Replacement characters from lossy decoding could hide a damaged input.
const utf8 = new TextDecoder("utf-8", { fatal: true });
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

async function anchor(file: FileHandle, cursor: number) {
  return hash(await readBlock(file, Math.max(0, cursor - ANCHOR), Math.min(cursor, ANCHOR)));
}

/** Read only complete JSONL records. Never advance past a partial record. A
 * malformed or oversized complete line is a counted coverage gap. Memory
 * stays bounded even for a multi-megabyte tool response without newlines. */
export async function readPage(
  dialect: TranscriptDialect,
  source: string | TranscriptFile,
  previous: NativeCursor = { cursor: 0 },
  tail = false,
): Promise<HistoryPage> {
  return withTranscriptFile(source, async ({ handle: f, initial }) => {
    const { size, mtimeMs, dev, ino, birthtimeMs } = initial;
    const identity = hash(JSON.stringify([dev, ino, birthtimeMs])).slice(0, 32);
    const reset =
      previous.cursor > size ||
      (previous.version !== undefined &&
        (!previous.version.startsWith(identity + ".") ||
          (previous.length === size && previous.modifiedAt !== mtimeMs) ||
          (previous.anchor !== undefined && previous.anchor !== (await anchor(f, previous.cursor)))));
    let cursor = reset ? 0 : previous.cursor;
    const version = (!reset && previous.version) || identity + "." + hash(String(mtimeMs)).slice(0, 16);
    if (tail && cursor === 0 && size > PAGE_BYTES) {
      const start = size - PAGE_BYTES;
      const cut = (await readBlock(f, start, PAGE_BYTES)).indexOf(10);
      if (cut >= 0) cursor = start + cut + 1;
    }
    const skippedPrefix = tail && cursor > 0;
    const observations: NativeObservation[] = [];
    let gaps = 0,
      lines = 0,
      offset = cursor,
      pending: Buffer[] = [],
      partial = false;
    let progress: HistoryPage["progress"] = "complete";
    outer: while (offset < size) {
      const data = await readBlock(f, offset, Math.min(PAGE_BYTES, size - offset));
      let start = 0;
      while (start < data.length) {
        const nl = data.indexOf(10, start);
        if (nl < 0) {
          if (offset + data.length - cursor <= MAX_LINE) pending.push(data.subarray(start));
          else pending = [];
          partial = true;
          break;
        }
        partial = false;
        const next = offset + nl + 1;
        if (next - cursor > MAX_LINE) gaps++;
        else {
          const last = data.subarray(start, nl);
          try {
            const line = utf8.decode(pending.length ? Buffer.concat([...pending, last]) : last).trim();
            if (line) {
              for (const item of dialect.parse(JSON.parse(line), cursor))
                observations.push(gaps ? { ...item, pageGapsBefore: gaps } : item);
            }
          } catch {
            gaps++;
          }
        }
        pending = [];
        cursor = next;
        start = nl + 1;
        lines++;
        if (
          !tail &&
          cursor < size &&
          (lines >= PAGE_LINES || cursor - previous.cursor >= PAGE_BYTES || (reset && cursor >= PAGE_BYTES))
        ) {
          progress = "more";
          break outer;
        }
      }
      offset += data.length;
    }
    if (partial) progress = "partial_line";
    // Attach positions to observations so taking the recent tail keeps
    // them intact. Empty pages and trailing gaps still have a total.
    if (gaps) for (const item of observations) item.pageGapsBefore ??= 0;
    const fingerprint = await anchor(f, cursor);
    return {
      observations,
      cursor,
      length: size,
      modifiedAt: mtimeMs,
      version,
      anchor: fingerprint,
      gaps,
      reset,
      progress,
      ...(skippedPrefix ? { recentOnly: true } : {}),
    };
  });
}
