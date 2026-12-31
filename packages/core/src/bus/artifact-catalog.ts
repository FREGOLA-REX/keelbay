import { HistoryChanges } from "./history-changes.js";
import type { Artifact, Message } from "../types.js";
import { put, type UnitOfWork } from "../unit-of-work.js";

export type ArtifactInput = Pick<Artifact,
  "originalName" | "mime" | "byteSize" | "hash" | "storageKey" | "createdBy" | "conversationId" | "sourceSessionId"
> & { registrationId?: string };

/** One record per upload. A first message may add provenance but can never
 * renumber an already referenced version or move it to another room. */
export class ArtifactCatalog {
  private readonly changes = new HistoryChanges();
  private readonly records = new Map<string, Readonly<Artifact>>();
  private pending = new Map<string, Readonly<Artifact>>();

  get entries(): ReadonlyMap<string, Readonly<Artifact>> { return this.records; }

  restore(file: Artifact, locate?: (file: Readonly<Artifact>) => string) {
    const storageKey = locate?.(file) ?? file.storageKey;
    if (storageKey === file.storageKey) this.records.set(file.id, Object.freeze(file));
    else this.stage({ ...file, storageKey });
  }

  private stage(file: Artifact, tx?: UnitOfWork) {
    Object.freeze(file);
    if (tx) {
      put(tx, this.records, file.id, file);
      put(tx, this.pending, file.id, file);
      tx.afterCommit(() => this.changes.touch(file.id));
    } else {
      this.records.set(file.id, file);
      this.pending.set(file.id, file);
      this.changes.touch(file.id);
    }
    return file;
  }

  create(input: ArtifactInput, workspaceId: string, createdAt: string, sourceBindingEpoch?: number, tx?: UnitOfWork) {
    const name = input.originalName.trim();
    if (!name) throw Error("originalName required");
    let version = 1;
    for (const file of this.records.values()) {
      if (file.originalName === name && file.conversationId === input.conversationId)
        version = Math.max(version, file.version + 1);
    }
    const id = input.registrationId ?? `art_${this.records.size + 1}_${input.hash.slice(1, 9)}`;
    if (this.records.has(id)) throw Error("artifact_id_conflict");
    return this.stage({
      id, workspaceId, conversationId: input.conversationId, hash: input.hash,
      mime: input.mime || "application/octet-stream", byteSize: input.byteSize, originalName: name,
      sourceSessionId: input.sourceSessionId, sourceBindingEpoch, version,
      storageKey: input.storageKey, createdBy: input.createdBy, createdAt,
    }, tx);
  }

  /** An unassigned upload is pinned by its first accepted post. */
  lookup(id: string, conversationId?: string) {
    const file = this.records.get(id);
    if (conversationId && file?.conversationId && file.conversationId !== conversationId) return;
    return file;
  }

  /** Preview and intake resolve the same complete list, without binding
   * an upload until the post is accepted. */
  select(conversationId: string, ids: readonly string[] = []) {
    const files = ids.map(id => {
      const file = this.lookup(id, conversationId);
      if (!file) throw Error("attachment_unavailable");
      return file;
    });
    const parts = files.map(({ id: artifactId, version }) => ({ kind: "artifact_ref" as const, artifactId, version }));
    return { parts, files };
  }

  private original(message: Message, id: string, version: number) {
    const file = this.lookup(id, message.conversationId);
    if (file && file.version === version) return file;
  }

  /** Callers authorize the post separately. Never use the latest version
   * of a file to repair an older reference or another room's receipt. */
  linked(message: Message, id: string) {
    for (const part of message.parts) {
      if (part.kind === "artifact_ref" && part.artifactId === id)
        return this.original(message, id, part.version);
    }
  }

  /** Attachment offsets count file parts, including unavailable slots. */
  *receipts(message: Message) {
    for (const part of message.parts)
      if (part.kind === "artifact_ref") yield this.original(message, part.artifactId, part.version);
  }

  /** A frozen envelope must not be delivered with an invalid receipt, or
   * silently reduced to text when an old attachment cannot be resolved. */
  resolve(message: Message): Artifact[] | undefined {
    const files: Artifact[] = [];
    for (const file of this.receipts(message)) {
      if (!file) return;
      files.push(file);
    }
    return files;
  }

  attach(id: string, message: Message, tx?: UnitOfWork) {
    const file = this.records.get(id);
    if (!file) throw Error(`artifact not found: ${id}`);
    if (file.sourceMessageId && file.conversationId) return;
    this.stage({
      ...file,
      sourceMessageId: file.sourceMessageId ?? message.id,
      conversationId: file.conversationId ?? message.conversationId,
    }, tx);
  }

  /** Existing IDs stay in registration order even when files are attached in
   * reverse order. A reader outside the change window needs the full list. */
  snapshot(revision?: number) {
    const artifactCursor = { revision: this.changes.current, count: this.records.size };
    const changed = revision === undefined ? undefined : this.changes.since(revision);
    if (!changed) return { artifactCursor, artifacts: [...this.records.values()] };
    const artifacts: Artifact[] = [];
    if (changed.size === 1) {
      for (const id of changed) artifacts.push(this.records.get(id)!);
    } else if (changed.size) {
      for (const file of this.records.values()) if (changed.has(file.id)) artifacts.push(file);
    }
    return { artifactCursor, artifactBase: { revision, count: artifacts.length }, artifacts };
  }

  /** Transfer ownership of pending rows to this save. On rollback restore
   * the map first, then the command's individual changes unwind in reverse. */
  take(tx: UnitOfWork, full: boolean) {
    tx.check();
    const pending = this.pending;
    if (pending.size) {
      this.pending = new Map();
      tx.rollback(() => { this.pending = pending; });
    }
    return (full ? this.records : pending).values();
  }
}
