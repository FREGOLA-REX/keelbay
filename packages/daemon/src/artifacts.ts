import { createHash } from "node:crypto";
import {
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  readFileSync,
  writeFileSync,
  openSync,
  closeSync,
  fstatSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Artifact, Session } from "@keelbay/core";
import type { DaemonRuntime } from "./runtime.js";
import { Rejected, requireThat } from "./modules/host.js";

export const MAX_ARTIFACT_BYTES = 8 * 1024 * 1024;
const digest = (bytes: Buffer) => "h" + createHash("sha256").update(bytes).digest("hex");

export function readRegularFile(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    requireThat(info.isFile() && info.nlink === 1, "invalid_file", 403);
    requireThat(info.size <= MAX_ARTIFACT_BYTES, "artifact_too_large", 413);
    const bytes = readFileSync(fd);
    requireThat(bytes.length <= MAX_ARTIFACT_BYTES, "artifact_too_large", 413);
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function writeFile(path: string, content: Buffer) {
  if (existsSync(path)) {
    requireThat(readRegularFile(path).equals(content), "destination_exists", 409);
    return;
  }
  writeFileSync(path, content, { mode: 0o600, flag: "wx" });
}

// A full content address belongs to this workspace's vault. Old snapshots
// also stored the former absolute path for Copy path. Recognize only keys
// that storeArtifact could have written. Never resolve or read the old root.
// This does not establish availability: every read still checks the local
// file, link count, length and digest under the caller's current authority.
export function locateArtifact(root: string, file: Readonly<Artifact>) {
  const key = file.storageKey;
  if (typeof key !== "string" || !isAbsolute(key)) return key;
  const previous = dirname(key);
  if (previous === root || basename(previous) !== basename(root)) return key;
  if (!/^h[a-f0-9]{64}$/.test(file.hash) || key !== join(previous, file.hash)) return key;
  return join(root, file.hash);
}

export function readArtifact(rt: DaemonRuntime, artifact: Artifact) {
  const key = resolve(artifact.storageKey);
  requireThat(
    dirname(key) === rt.paths.artifacts && realpathSync(rt.paths.artifacts) === rt.paths.artifacts,
    "invalid_storage",
    403,
  );
  requireThat(existsSync(key), "artifact_missing", 410);
  const content = readRegularFile(key);
  requireThat(
    content.length === artifact.byteSize &&
      /^h(?:[a-f0-9]{16}|[a-f0-9]{64})$/.test(artifact.hash) &&
      digest(content).startsWith(artifact.hash),
    "artifact_changed",
    409,
  );
  return content;
}

export function storeArtifact(
  rt: DaemonRuntime,
  input: { content: Buffer; name: string; mime: string; conversationId?: string; sender?: Session; uploadKey?: string },
) {
  const { content, sender, conversationId } = input;
  const name = input.name.trim().replace(/[\\/:*?"<>|\x00-\x1f]/g, "_");
  requireThat(name && name !== "." && name !== ".." && Buffer.byteLength(name) <= 180, "invalid_filename", 422);
  requireThat(content.length <= MAX_ARTIFACT_BYTES, "artifact_too_large", 413);
  if (sender && conversationId && conversationId !== "dm_" + sender.id)
    requireThat(rt.modules.member(conversationId, sender.id)?.permissions.includes("write"), "purpose_denied", 403);
  const hash = digest(content);
  const storageKey = join(rt.paths.artifacts, hash);
  requireThat(realpathSync(rt.paths.artifacts) === rt.paths.artifacts, "invalid_storage", 403);
  const createdBy = sender ? [...rt.bus.participants.values()].find((p) => p.sessionId === sender.id)?.id : "user";
  requireThat(createdBy, "unavailable", 404);
  // Only a browser draft supplies this key. The registration itself is
  // the receipt. A retry cannot silently publish new bytes or repair a file.
  let registrationId: string | undefined;
  if (input.uploadKey !== undefined) {
    requireThat(!sender && conversationId && rt.bus.conversations.has(conversationId), "invalid_upload_target", 422);
    registrationId = "art_web_" + createHash("sha256").update(input.uploadKey).digest("hex");
    const previous = rt.bus.artifacts.get(registrationId);
    if (previous) {
      requireThat(
        previous.createdBy === createdBy && previous.conversationId === conversationId &&
        previous.originalName === name && previous.mime === input.mime &&
        previous.byteSize === content.length && previous.hash === hash,
        "upload_conflict",
      );
      readArtifact(rt, previous);
      return { ...previous };
    }
  }
  writeFile(storageKey, content);
  try {
    return rt.bus.createArtifact({
      registrationId,
      originalName: name,
      mime: input.mime,
      byteSize: content.length,
      hash,
      storageKey,
      createdBy,
      conversationId,
      sourceSessionId: sender?.id,
    });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ERR_SQLITE_ERROR")) throw error;
    // A driver message may include local paths, schema details or user data.
    console.error("[keelbay] artifact registration failed", "errcode" in error ? error.errcode : error.code);
    throw new Rejected(500, "artifact_registration_failed");
  }
}

/** Resolve every existing component, without following directory or file aliases into
 * a different scope. No overwriting user edits. The daemon home is never a file source. */
function resolveLocal(rt: DaemonRuntime, session: Session, requested: string) {
  requireThat(session.workdir, "missing_workdir", 422);
  const root = realpathSync(session.workdir);
  const target = resolve(root, requested);
  requireThat(
    target.startsWith(root + sep) && target !== rt.paths.home && !target.startsWith(rt.paths.home + sep),
    "outside_workspace",
    403,
  );
  let parent = root;
  for (const part of relative(root, target).split(sep)) {
    parent = join(parent, part);
    const info = lstatSync(parent, { throwIfNoEntry: false });
    if (!info) break;
    requireThat(!info.isSymbolicLink(), "file_alias_denied", 403);
    const real = realpathSync(parent);
    requireThat(real !== rt.paths.home && !real.startsWith(rt.paths.home + sep), "outside_workspace", 403);
  }
  return { target, root };
}

export function readWorkspaceFile(rt: DaemonRuntime, session: Session, requested: string) {
  return readRegularFile(resolveLocal(rt, session, requested).target);
}

export function materialize(rt: DaemonRuntime, session: Session, file: Artifact, content: Buffer, requested?: string) {
  const { target, root } = resolveLocal(
    rt,
    session,
    requested || join(".keelbay", "cache", file.id, basename(file.originalName)),
  );
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  requireThat(realpathSync(dirname(target)) === dirname(target), "file_alias_denied", 403);
  writeFile(target, content);
  return relative(root, target);
}
