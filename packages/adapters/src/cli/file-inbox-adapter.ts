import { createHash, randomUUID } from "node:crypto";
import { constants, linkSync, lstatSync, mkdirSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  FILE_INBOX_ID,
  fnv1a,
  type AdapterCapabilityFlags,
  type DiscoveredEndpoint,
  type Delivery,
  type InvocationGuard,
  type InjectResult,
  type Message,
  type Readiness,
  type Session,
  type SessionAdapter,
  type VerifyResult,
} from "@keelbay/core";

const validPart = (part: string) => part && !/[\\/\0]/.test(part) && part !== ".." && part !== ".";

function directory(path: string) {
  // Check each component before creating its child, including the inbox root.
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

function removeStage(path: string) {
  try {
    unlinkSync(path);
  } catch (error) {
    // A cleanup problem cannot change the outcome of an already published write.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[keelbay] inbox staging cleanup failed");
  }
}

async function stage(owned: string[], path: string, text: string) {
  const file = await open(path, "wx", 0o600);
  owned.push(path);
  try {
    await file.writeFile(text);
  } finally {
    await file.close();
  }
}

async function readRegular(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw Error("invalid_inbox_record");
    return await file.readFile();
  } finally {
    await file.close();
  }
}

function baseName(message: Message, delivery?: Delivery) {
  // The timestamp is for human ordering. Only the immutable operation key identifies the write.
  const stamp = new Date(message.createdAt).toISOString().replace(/[:.]/g, "-");
  const key = delivery?.submissionId ?? createHash("sha256").update(message.id).digest("hex");
  if (!validPart(key)) throw Error("invalid_inbox_operation");
  return stamp + "_op-" + key;
}

function addressedTo(session: Session, message: Message, delivery?: Delivery) {
  return (
    validPart(message.id) &&
    (!delivery ||
      (delivery.messageId === message.id &&
        delivery.recipientSessionId === session.id &&
        (delivery.bindingEpoch ?? 1) === (session.bindingEpoch ?? 1)))
  );
}

function envelope(session: Session, message: Message, path: string, delivery?: Delivery, legacy = false) {
  return {
    messageId: message.id,
    traceId: message.traceId,
    sessionId: session.id,
    nativeIdentity: session.nativeIdentity,
    path,
    deliveryId: legacy ? undefined : delivery?.id,
    submissionId: legacy ? undefined : delivery?.submissionId,
    bindingEpoch: legacy ? undefined : (session.bindingEpoch ?? 1),
    messageRevision: legacy ? undefined : (delivery?.messageRevision ?? message.revision),
  };
}

/** The visible .txt is the publication marker. MCP separately pulls the frozen input after settlement. */
export class FileInboxAdapter implements SessionAdapter {
  readonly id = FILE_INBOX_ID;
  readonly capabilities: AdapterCapabilityFlags = {
    channels: ["file_inbox"],
    discover: false,
    read: true,
    write: true,
    idleSignal: false,
    tail: true,
    createSession: false,
    streamProgress: false,
    attachWorktree: false,
    uploadArtifacts: false,
  };

  constructor(private readonly rootDir: string) {}

  async discover(): Promise<DiscoveredEndpoint[]> {
    return [];
  }

  inboxDir(session: Session) {
    if (![session.provider, session.nativeIdentity].every(validPart)) throw Error("invalid_inbox_identity");
    return join(this.rootDir, session.provider, session.nativeIdentity);
  }

  private checkDir(session: Session, create = false) {
    const dir = this.inboxDir(session);
    for (const part of [this.rootDir, join(this.rootDir, session.provider), dir]) {
      if (directory(part)) continue;
      if (!create) return false;
      mkdirSync(part, { recursive: true, mode: 0o700 });
      if (!directory(part)) return false;
    }
    // W10-DEFECT-12: Verify canonical realpath confinement so a swapped symlink parent
    // cannot redirect publication outside `this.rootDir`.
    try {
      const rootReal = realpathSync(this.rootDir);
      const dirReal = realpathSync(dir);
      if (dirReal !== join(rootReal, session.provider, session.nativeIdentity)) return false;
    } catch {
      return false;
    }
    return true;
  }

  /** Only during single-writer startup, before accepting commands. Never remove a published .txt or .json pathname. */
  discardInterruptedStages(deliveries: readonly Delivery[]) {
    if (!directory(this.rootDir)) return;
    // W12-DEFECT-02 + writer.test.ts POSIX at-most-once invariant ("Never remove a published pathname"):
    // Because `inject()` publishes `.txt` via `linkSync` (never overwriting an existing `.txt`) and
    // `retryUncertain()` always allocates a fresh `submissionId`, startup recovery cleans ONLY
    // `.keelbay-*.{body,meta}` staging files in `this.rootDir` and NEVER deletes any published
    // `*_op-*.json` tombstone in `sessDir` — preventing post-publish SIGKILL + consumer `.txt`
    // consumption from deleting the tombstone and allowing duplicate delivery.
    for (const d of deliveries) {
      if (
        d.channel !== "file_inbox" ||
        (d.state !== "uncertain" && d.state !== "dispatching") ||
        !d.submissionId ||
        !validPart(d.submissionId)
      ) {
        continue;
      }
      for (const suffix of ["body", "meta"]) removeStage(this.stagePath(d.submissionId, suffix));
    }
    try {
      for (const name of readdirSync(this.rootDir)) {
        if (/^\.keelbay-.+\.(?:body|meta)$/.test(name)) {
          const full = join(this.rootDir, name);
          if (lstatSync(full, { throwIfNoEntry: false })?.isFile()) removeStage(full);
        }
      }
    } catch {
      /* best-effort stage scan */
    }
  }

  private stagePath(id: string, suffix: string) {
    return join(this.rootDir, ".keelbay-" + id + "." + suffix);
  }

  /** A process-bound session whose process exited has nobody left to read its inbox. */
  async readiness(session: Session): Promise<Readiness> {
    const pid = /^pid-(\d+)$/.exec(session.nativeIdentity)?.[1];
    if (!pid || isAlive(Number(pid))) return { ready: true };
    return { ready: false, reason: "offline", detail: `process ${pid} has exited` };
  }

  async inject(
    session: Session,
    message: Message,
    compiledQuery: string,
    delivery?: Delivery,
    allowed?: InvocationGuard,
  ): Promise<InjectResult> {
    const denied = {
      ok: false,
      rejectedBeforeStart: true,
      hold: "permission_changed",
      error: "invalid_inbox_target",
    } as const;
    if (!addressedTo(session, message, delivery) || !this.checkDir(session, true) || (allowed && !allowed()))
      return denied;
    const base = join(this.inboxDir(session), baseName(message, delivery));
    const path = base + ".txt";
    const metaPath = base + ".json";
    const id = delivery?.submissionId ?? randomUUID();
    const body = this.stagePath(id, "body");
    const metadata = this.stagePath(id, "meta");
    const record = { ...envelope(session, message, path, delivery), at: new Date().toISOString() };
    const owned: string[] = [];
    try {
      await stage(owned, body, compiledQuery);
      await stage(owned, metadata, JSON.stringify(record, null, 2));
      // No await between the final lease check and publication. link never replaces another file.
      if (!this.checkDir(session) || (allowed && !allowed())) return denied;
      if (lstatSync(path, { throwIfNoEntry: false })) throw Error("inbox_target_exists");
      linkSync(metadata, metaPath);
      try {
        linkSync(body, path);
      } catch (err) {
        // W10-DEFECT-10: Roll back freshly linked `.json` if `.txt` publication fails so no orphan `.json` lingers.
        removeStage(metaPath);
        throw err;
      }
      return { ok: true, proof: "written", nativeMessageId: path };
    } finally {
      if (directory(this.rootDir)) owned.forEach(removeStage);
    }
  }

  // Only pre-upgrade files used a non-deterministic dispatch time. Cache names, never proof.
  private readonly legacy = new Map<string, { version: string; byMessage: Map<string, string[]> }>();
  private async legacyNames(dir: string, messageId: string) {
    // W10-DEFECT-12: Use lstat() (never follow symlinks) and fail closed if `dir` is not a real directory.
    const info = await lstat(dir, { bigint: true });
    if (!info.isDirectory()) return [];
    const version = [info.dev, info.ino, info.mtimeNs, info.ctimeNs].join("/");
    let index = this.legacy.get(dir);
    if (index?.version !== version) {
      const byMessage = new Map<string, string[]>();
      for (const file of await readdir(dir)) {
        const match = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_(msg_.+)\.txt$/.exec(file);
        if (!match) continue;
        const names = byMessage.get(match[1]) ?? [];
        names.push(file.slice(0, -4));
        byMessage.set(match[1], names);
      }
      index = { version, byMessage };
      this.legacy.set(dir, index);
    }
    return index.byMessage.get(messageId) ?? [];
  }

  /** Missing, partial and mismatched files never authorize replay. */
  async verify(
    session: Session,
    message: Message,
    compiledContextHash: string,
    frozenQuery?: string,
    delivery?: Delivery,
  ): Promise<VerifyResult> {
    try {
      if (!addressedTo(session, message, delivery) || !this.checkDir(session)) return { status: "unknown" };
      const dir = this.inboxDir(session);
      const current = baseName(message, delivery);
      // W10-DEFECT-10: Only suppress legacy fallback when BOTH `.json` and `.txt` exist (an orphan half-publish must not mask history).
      const exists = [".json", ".txt"].every((ext) => lstatSync(join(dir, current + ext), { throwIfNoEntry: false }));
      const names = exists ? [current] : await this.legacyNames(dir, message.id);
      for (const name of names) {
        const path = join(dir, name + ".txt");
        try {
          const record = JSON.parse((await readRegular(join(dir, name + ".json"), 65536)).toString("utf8"));
          // Older pairs lack the operation identity. They prove at most the logical delivery.
          const expected = envelope(session, message, path, delivery, name !== current);
          if (Object.entries(expected).some(([key, value]) => record[key] !== value)) continue;
          const frozen = frozenQuery === undefined ? undefined : Buffer.from(frozenQuery);
          const bytes = await readRegular(path, frozen?.length ?? 1_048_576);
          if (frozen && !bytes.equals(frozen)) continue;
          if (fnv1a(bytes.toString("utf8")) !== compiledContextHash) continue;
          return {
            status: "present",
            proof: "written",
            nativeMessageId: path,
            ...(expected.submissionId && { submissionId: expected.submissionId }),
          };
        } catch {
          // An unreadable pair proves nothing about a different historical candidate.
        }
      }
    } catch {
      // Read errors and unsafe files provide no evidence.
    }
    return { status: "unknown" };
  }
}

function isAlive(pid: number) {
  // W10-DEFECT-11: Strictly reject non-positive or out-of-range PIDs (pid 0 signals own process group; >= 2^31 overflows pid_t).
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
