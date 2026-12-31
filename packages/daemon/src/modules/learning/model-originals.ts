import type { IsolatedExecutor } from "@keelbay/adapters";
import type { ScopedToolSpec } from "@keelbay/mcp";
import { z } from "zod";
import { fingerprint } from "../catalog.js";
import { type Evidence } from "../model.js";
import { hasDelimitedInput, openRequest, tableHint, tablePage } from "../work-open.js";
import { originalDigest, originalPage } from "../source-text.js";
import { type Host, requireThat } from "../host.js";
import type { ModelStep } from "./model-roles.js";

export type Projection = {
  ref: string; hash: string; query: Parameters<typeof tablePage>[2]; responseHash: string;
};
const schema = openRequest.shape.table.unwrap();
export type OriginalFile = { ref: string; text: string; locator?: string; optional?: true };

// Public refs are deliberately opaque. A native file reader cannot
// resolve these into a local path. Names are metadata on a successful read.
// The graph assigns the same locator for a source in each authorized
// subset. A locator is never authority to read a different subset.
const handle = (file: OriginalFile, index: number) => file.locator ?? "record-" + (index + 1);
export function readingList(files: OriginalFile[]) {
  return files.map((f, i) => ({ ref: handle(f,i), ...originalDigest(f.text) }));
}
function manifest(files: OriginalFile[]) {
  return files.map(f => ({ ref: f.ref, ...originalDigest(f.text) }));
}

function asEvidence(file: OriginalFile, ref: string): Evidence {
  const {hash,total} = originalDigest(file.text);
  return { name: "attachment", kind: "file", text: "", ref, contentHash: hash,
    file: { name: file.ref, byteSize: total, version: 1, mime: "text/plain" } };
}
export function projectionsAvailable(files: OriginalFile[]) {
  return hasDelimitedInput(files.map((f,i)=>asEvidence(f,handle(f,i))));
}

// A replay job is not a turn of the person who granted it. Its receipts
// must never satisfy an assignee's reads or carry over to another arm.
export class ModelOriginals {
  readonly projections: Projection[] = [];
  private readonly actor: string;
  constructor(private host: Host, private jobId: string) {
    this.actor = "model:" + jobId;
  }
  /** Expose `keelbay_read` as a `ScopedToolSpec` so Background.invoke can mount offloaded
   * originals and study diagnostic tools (`learning_probe` / `learning_prompt`) on one single
   * MCP server without discarding either capability (`release-check`). */
  toolSpec(signal: AbortSignal, current: () => ModelStep, tables = false): ScopedToolSpec {
    const read = z.strictObject({ ref: z.string().min(1).max(256), offset: z.int().nonnegative().optional() });
    const toolSchema = tables ? read.extend({ table: schema.optional() }) : read;
    let calls = 0;
    return {
      name: "keelbay_read",
      description: "Read one authorized source. Use the same ref with offset=nextOffset until null.",
      schema: toolSchema,
      handler: (rawInput) => {
        try {
          signal.throwIfAborted();
          const input = toolSchema.parse(rawInput);
          const { ref, offset } = input;
          if ("table" in input && offset !== undefined) throw Error("ambiguous_request");
          const projection = "table" in input ? (input.table as Parameters<typeof tablePage>[2]) : undefined;
          requireThat(++calls <= 96, "read_limit");
          const file = current().originals?.find((f, i) => handle(f, i) === ref);
          requireThat(file, "original_unavailable");
          const item = asEvidence(file, ref);
          if (projection) {
            this.requireComplete([file]);
            const result = tablePage(item, Buffer.from(file.text), projection);
            this.projections.push({ ref, hash: item.contentHash!, query: projection, responseHash: fingerprint(result) });
            return result;
          }
          const { receipt, page } = originalPage(file.text, offset ?? 0, 8000, true);
          const { store } = this.host;
          store.tx.run((tx) =>
            store.reads.append(tx, this.actor, 0, [{
              via: "keelbay_read", attemptId: this.jobId, ref: file.ref, ...receipt,
            }]),
          );
          const complete = tables && page.nextOffset === null && this.evidence([file])[0]!.coverage === "complete";
          const hint = complete ? tableHint(item, Buffer.from(file.text)) : undefined;
          return { ref, name: file.ref, offset: offset ?? 0, nextOffset: page.nextOffset, ...receipt, tables: hint, text: page.text };
        } catch {
          // A denial must not distinguish a missing source from a revoked one.
          throw Error("original_unavailable");
        }
      },
    };
  }
  async run(execute: IsolatedExecutor, invocation: Parameters<IsolatedExecutor>[0],
    current: () => ModelStep, tables = false) {
    // Most daemon processes never need a model-side MCP server. Load the
    // transport only for a leased execution with originals, and honor
    // cancellation that races the first import.
    invocation.signal.throwIfAborted();
    const { originalServer, withScopedServer } = await import("@keelbay/mcp");
    invocation.signal.throwIfAborted();
    let calls = 0;
    const server = originalServer((ref, offset, query) => {
      invocation.signal.throwIfAborted();
      requireThat(++calls <= 96, "read_limit");
      const file = current().originals?.find((f, i) => handle(f,i) === ref);
      requireThat(file, "original_unavailable");
      const item = asEvidence(file,ref);
      if (query) {
        this.requireComplete([file]);
        const result = tablePage(item,Buffer.from(file.text),query);
        this.projections.push({ ref, hash: item.contentHash!, query, responseHash: fingerprint(result) });
        return result;
      }
      const { receipt, page } = originalPage(file.text, offset, 8000, true);
      const { store } = this.host;
      store.tx.run(tx => store.reads.append(tx, this.actor, 0, [{
        via: "keelbay_read", attemptId: this.jobId, ref: file.ref, ...receipt,
      }]));
      const complete = tables && page.nextOffset === null && this.evidence([file])[0]!.coverage === "complete";
      const hint = complete ? tableHint(item,Buffer.from(file.text)) : undefined;
      return { ref, name: file.ref, offset, nextOffset: page.nextOffset, ...receipt, tables: hint, text: page.text };
    }, tables ? schema : undefined);
    return withScopedServer(server, invocation.signal, url =>
      execute({ ...invocation, tools: { url, names: ["keelbay_read"] } }));
  }
  evidence(files: OriginalFile[]) {
    const reads = this.host.store.reads;
    return manifest(files).map(({ ref, hash, total }) => ({
      ref, hash, total,
      coverage: reads.coverage(this.jobId, this.actor, 0, ref, hash, total),
      pages: reads.suppliedPages(this.jobId, this.actor, 0, ref, hash, total, 0, 96),
    }));
  }
  requireComplete(files: OriginalFile[]) {
    const required = files.filter((f) => !f.optional);
    requireThat(this.evidence(required).every((f) => f.coverage === "complete"), "incomplete_originals");
  }
}
