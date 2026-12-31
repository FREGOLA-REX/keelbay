import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { acquireGitRefLock, reserveWorkdir, tryAcquireGitRefLock, withGitRefLock, workdirSlot } from "@keelbay/adapters";
import { put, type ManagedWorktree, type WorktreeDiffFile, type WorktreeDiffReport, type WorktreeView } from "@keelbay/core";
import { z } from "zod";
import { id, requireThat, type Host } from "./host.js";
import type { Work } from "./model.js";
import type { WorkAcceptance } from "./work-acceptance.js";

const execFileAsync = promisify(execFile);
const GIT_SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const BRANCH_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,95}$/;
const MAX_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_UNTRACKED_FILES = 500;
const MAX_UNTRACKED_PREVIEW_FILES = 64;
const MAX_UNTRACKED_PREVIEW_FILE_BYTES = 64 * 1024;
const MAX_UNTRACKED_SINGLE_PATH_BYTES = 256 * 1024;
const MAX_UNTRACKED_PREVIEW_TOTAL_BYTES = 256 * 1024;

export type { ManagedWorktree, WorktreeDiffFile, WorktreeDiffReport, WorktreeView };

async function runGit(cwd: string, args: string[], maxBuffer = 8 * 1024 * 1024): Promise<string> {
  // Hard defense-in-depth: never allow destructive, remote-mutating, or unconditional branch-deletion git verbs inside WorktreeRegistry.
  const verb = args[0];
  requireThat(
    verb === "rev-parse" ||
      verb === "status" ||
      verb === "diff" ||
      verb === "worktree" ||
      verb === "update-ref",
    "forbidden_git_operation",
    403,
  );
  if (verb === "worktree") {
    requireThat(
      args[1] === "add" || args[1] === "remove" || args[1] === "list",
      "forbidden_git_operation",
      403,
    );
    requireThat(!args.includes("--force") && !args.includes("-f"), "forbidden_git_force", 403);
  }
  if (verb === "update-ref") {
    // Strict Git atomic compare-and-delete ONLY (`contract-check`):
    // `git update-ref -d refs/heads/<valid-branch> <exact-40/64-hex-oldSha>`.
    // Never allows unconditional `branch -D` or deleting a branch whose ref has advanced!
    requireThat(
      args.length === 4 &&
        args[1] === "-d" &&
        typeof args[2] === "string" &&
        args[2].startsWith("refs/heads/") &&
        BRANCH_SLUG_RE.test(args[2].slice("refs/heads/".length)) &&
        typeof args[3] === "string" &&
        GIT_SHA_RE.test(args[3]),
      "forbidden_git_operation",
      403,
    );
  }
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      shell: false,
      maxBuffer,
      timeout: 30_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`git_command_failed:${verb}:${msg.slice(0, 240)}`);
  }
}

export function assertNoSymlinkEscape(isolationRoot: string, candidatePath: string, requireExists: boolean): string {
  requireThat(isAbsolute(isolationRoot) && isAbsolute(candidatePath), "absolute_path_required", 422);
  // W9-DEFECT-02 + CHIEF-ADDENDUM: Use non-following `lstatSync` directly (never `existsSync`,
  // which follows symlinks and returns `false` on dangling symlinks pointing outside `isolationRoot`).
  const rootStat = lstatSync(isolationRoot, { throwIfNoEntry: false });
  requireThat(Boolean(rootStat), "isolation_root_missing", 422);
  requireThat(!rootStat!.isSymbolicLink() && rootStat!.isDirectory(), "invalid_isolation_root", 422);
  const canonicalRoot = realpathSync(isolationRoot);
  const resolvedRoot = resolve(isolationRoot);
  const resolvedCandidate = resolve(candidatePath);
  const relCanonical = relative(canonicalRoot, resolvedCandidate);
  const relRaw = relative(resolvedRoot, resolvedCandidate);
  const validRel = (r: string) => r.length > 0 && r !== ".." && !r.startsWith(".." + sep) && !isAbsolute(r);
  const rel = validRel(relCanonical) ? relCanonical : validRel(relRaw) ? relRaw : "";
  requireThat(rel.length > 0, "worktree_outside_root", 403);

  // Walk every path segment beneath `canonicalRoot` using non-following `lstatSync` to block
  // both live and dangling symlink escapes even when the leaf directory has not yet been created.
  const segments = rel.split(sep).filter(Boolean);
  let cursor = canonicalRoot;
  for (const seg of segments) {
    cursor = resolve(cursor, seg);
    const st = lstatSync(cursor, { throwIfNoEntry: false });
    if (!st) {
      if (requireExists) requireThat(false, "worktree_path_missing", 404);
      break;
    }
    requireThat(!st.isSymbolicLink(), "symlink_escape", 403);
  }

  if (requireExists) {
    const canonicalTarget = realpathSync(cursor);
    const canonicalRel = relative(canonicalRoot, canonicalTarget);
    requireThat(validRel(canonicalRel), "symlink_escape", 403);
    return canonicalTarget;
  }
  return resolve(canonicalRoot, rel);
}

function validateBranchName(branch: string) {
  requireThat(
    BRANCH_SLUG_RE.test(branch) &&
      !branch.startsWith("-") &&
      !branch.includes("..") &&
      !branch.includes("@{") &&
      !branch.endsWith(".") &&
      !branch.endsWith(".lock") &&
      !branch.endsWith("/"),
    "invalid_branch_name",
    422,
  );
}

async function resolveGitDirs(dir: string): Promise<{ topLevel: string; commonGitDir: string }> {
  const topRaw = (await runGit(dir, ["rev-parse", "--show-toplevel"])).trim();
  const commonRaw = (await runGit(dir, ["rev-parse", "--git-common-dir"])).trim();
  const topLevel = realpathSync(topRaw);
  const commonGitDir = realpathSync(isAbsolute(commonRaw) ? commonRaw : resolve(dir, commonRaw));
  return { topLevel, commonGitDir };
}

function parsePorcelainZ(raw: string): { statusByPath: Map<string, string>; untracked: string[]; dirty: boolean } {
  const statusByPath = new Map<string, string>();
  const untracked: string[] = [];
  if (!raw) return { statusByPath, untracked, dirty: false };
  const parts = raw.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    const code = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (!filePath) continue;
    if (code === "??") {
      untracked.push(filePath);
    } else {
      statusByPath.set(filePath, code.trim() || code);
      // Rename/copy entries carry an extra NUL-separated original path immediately after.
      if (code.includes("R") || code.includes("C")) i += 1;
    }
  }
  return { statusByPath, untracked, dirty: statusByPath.size > 0 || untracked.length > 0 };
}

function trimTrailingIncompleteUtf8(buf: Buffer): Buffer {
  let end = buf.byteLength;
  if (end === 0) return buf;
  let start = end - 1;
  while (start >= 0 && end - start < 4 && (buf[start]! & 0xc0) === 0x80) {
    start -= 1;
  }
  if (start >= 0) {
    const lead = buf[start]!;
    let expectedLen = 1;
    if ((lead & 0x80) === 0x00) expectedLen = 1;
    else if ((lead & 0xe0) === 0xc0) expectedLen = 2;
    else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
    else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
    if (start + expectedLen > end) {
      end = start;
    }
  }
  return end === buf.byteLength ? buf : buf.subarray(0, end);
}

/**
 * Git C-quote a diff path whenever it contains control characters (`\x00-\x1f`, `\x7f`), `"` or `\\`
 * so untracked filenames containing `\n` can NEVER inject forged unified diff headers (`v1.1.1-check`).
 */
function quoteGitDiffPath(prefix: "a/" | "b/", relPath: string): string {
  const full = `${prefix}${relPath}`;
  if (!/[\x00-\x1f\x7f"\\]/.test(full)) return full;
  let out = '"';
  for (let i = 0; i < full.length; i += 1) {
    const ch = full[i]!;
    const code = full.charCodeAt(i);
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code < 0x20 || code === 0x7f) out += "\\" + code.toString(8).padStart(3, "0");
    else out += ch;
  }
  return out + '"';
}

function normalizeDiffFilterPath(raw?: string): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+/g, "/").replace(/\/+$/, "");
  if (cleaned === "." || cleaned.includes("\0")) return undefined;
  return cleaned || undefined;
}

/**
 * dag-ui / v1.1.1-check / v1.1.1-check: Safely synthesize read-only unified diff hunks
 * (`--- /dev/null` / `+++ b/<path>`) for UTF-8 untracked new files inside a canonical worktree root:
 * - TOCTOU-free `openSync(..., O_RDONLY | O_NOFOLLOW)` + `fstatSync` + bounded `readSync(perFileCap + 1)`
 * - Git C-quoted headers preventing newline/control-char header injection
 * - Directory prefix & `./`-normalized `filterPath`
 * - Enforces `totalCap` even on the first chunk and surfaces `previewTruncated` / `previewOmittedCount`
 */
function buildUntrackedSyntheticDiff(
  worktreePath: string,
  untrackedPaths: readonly string[],
  filterPath?: string,
): { buffer: Buffer; previewTruncated: boolean; previewOmittedCount: number } {
  const normFilter = normalizeDiffFilterPath(filterPath);
  const matched = normFilter
    ? untrackedPaths.filter((p) => p === normFilter || p.startsWith(`${normFilter}/`))
    : untrackedPaths;
  const exactSingleFile = Boolean(normFilter && untrackedPaths.includes(normFilter));
  const candidates = exactSingleFile
    ? matched.filter((p) => p === normFilter).slice(0, 1)
    : matched.slice(0, MAX_UNTRACKED_PREVIEW_FILES);
  let omittedCount = Math.max(0, matched.length - candidates.length);
  if (!candidates.length && omittedCount === 0) {
    return { buffer: Buffer.alloc(0), previewTruncated: false, previewOmittedCount: 0 };
  }
  const perFileCap = exactSingleFile ? MAX_UNTRACKED_SINGLE_PATH_BYTES : MAX_UNTRACKED_PREVIEW_FILE_BYTES;
  const totalCap = exactSingleFile ? MAX_UNTRACKED_SINGLE_PATH_BYTES + 4096 : MAX_UNTRACKED_PREVIEW_TOTAL_BYTES;
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let previewTruncated = omittedCount > 0;
  // W14-DEFECT-03: Fail closed when OS does not expose `O_NOFOLLOW` (never silently degrade to 0).
  if (typeof fsConstants.O_NOFOLLOW !== "number" || fsConstants.O_NOFOLLOW === 0) {
    return {
      buffer: Buffer.alloc(0),
      previewTruncated: matched.length > 0,
      previewOmittedCount: matched.length,
    };
  }
  const noFollowFlag = fsConstants.O_NOFOLLOW;

  for (let idx = 0; idx < candidates.length; idx += 1) {
    const relPath = candidates[idx]!;
    if (totalBytes >= totalCap) {
      previewTruncated = true;
      omittedCount += candidates.length - idx;
      break;
    }
    if (!relPath || isAbsolute(relPath) || relPath.includes("\0") || relPath === ".git" || relPath.startsWith(".git/")) continue;
    const segments = relPath.split("/").filter(Boolean);
    if (!segments.length || segments.some((s) => s === "." || s === "..")) continue;
    // Walk every parent segment under canonical `worktreePath` using guarded non-following `lstatSync`,
    // capturing the leaf's `(dev, ino)` to defeat parent-directory symlink-swap TOCTOU across `openSync`.
    let cursor = worktreePath;
    let safe = true;
    let leafStat: ReturnType<typeof lstatSync> | undefined;
    for (let i = 0; i < segments.length; i += 1) {
      cursor = resolve(cursor, segments[i]!);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(cursor, { throwIfNoEntry: false });
      } catch {
        safe = false;
        break;
      }
      if (!st || st.isSymbolicLink()) {
        safe = false;
        break;
      }
      if (i < segments.length - 1) {
        if (!st.isDirectory()) {
          safe = false;
          break;
        }
      } else {
        if (!st.isFile()) {
          safe = false;
          break;
        }
        leafStat = st;
      }
    }
    if (!safe || !leafStat) continue;
    let canonicalLeaf: string;
    try {
      canonicalLeaf = realpathSync(cursor);
    } catch {
      continue;
    }
    const relCheck = relative(worktreePath, canonicalLeaf);
    if (!relCheck || relCheck === ".." || relCheck.startsWith(".." + sep) || isAbsolute(relCheck)) continue;

    // TOCTOU-hardened open (`W14-DEFECT-03`): O_NOFOLLOW + fstatSync `(dev, ino)` match against `leafStat`
    // + post-open canonical parent-directory containment re-check + bounded `readSync(perFileCap + 1)`.
    let fd: number | undefined;
    let fileSize = 0;
    let raw = Buffer.alloc(0);
    let exceededPerFileCap = false;
    try {
      fd = openSync(cursor, fsConstants.O_RDONLY | noFollowFlag | (fsConstants.O_NONBLOCK ?? 0));
      const fst = fstatSync(fd);
      if (!fst.isFile() || fst.dev !== leafStat.dev || fst.ino !== leafStat.ino) continue;
      // Re-verify parent directory remains strictly inside canonical `worktreePath` & leaf path still resolves to same inode.
      const parentReal = realpathSync(dirname(cursor));
      const parentRel = relative(worktreePath, parentReal);
      if (parentReal !== worktreePath && (!parentRel || parentRel === ".." || parentRel.startsWith(".." + sep) || isAbsolute(parentRel))) {
        continue;
      }
      const postLeaf = lstatSync(cursor, { throwIfNoEntry: false });
      if (!postLeaf || postLeaf.isSymbolicLink() || postLeaf.dev !== fst.dev || postLeaf.ino !== fst.ino) {
        continue;
      }
      fileSize = fst.size;
      if (fst.size > perFileCap) {
        exceededPerFileCap = true;
      } else {
        const readBuf = Buffer.allocUnsafe(perFileCap + 1);
        let offset = 0;
        while (offset < readBuf.byteLength) {
          const n = readSync(fd, readBuf, offset, readBuf.byteLength - offset, offset);
          if (n <= 0) break;
          offset += n;
        }
        if (offset > perFileCap) {
          exceededPerFileCap = true;
          fileSize = Math.max(fileSize, offset);
        } else {
          raw = readBuf.subarray(0, offset);
        }
      }
    } catch {
      continue;
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {}
      }
    }

    const qA = quoteGitDiffPath("a/", relPath);
    const qB = quoteGitDiffPath("b/", relPath);
    let hunkText: string;
    if (exceededPerFileCap) {
      previewTruncated = true;
      hunkText =
        `diff --git ${qA} ${qB}\n` +
        `new file mode 100644\n` +
        `--- /dev/null\n` +
        `+++ ${qB}\n` +
        `@@ -0,0 +1,1 @@\n` +
        `+[untracked file omitted from inline preview: ${fileSize} bytes exceeds ${perFileCap} byte cap]\n`;
    } else if (raw.includes(0) || !isUtf8(raw)) {
      const fullBlobId = createHash("sha1").update(`blob ${raw.byteLength}\0`).update(raw).digest("hex");
      const blobId = /^0{7}/.test(fullBlobId) ? fullBlobId : fullBlobId.slice(0, 7);
      hunkText =
        `diff --git ${qA} ${qB}\n` +
        `new file mode 100644\n` +
        `index 0000000..${blobId}\n` +
        `Binary files /dev/null and ${qB} differ\n`;
    } else if (raw.byteLength === 0) {
      hunkText =
        `diff --git ${qA} ${qB}\n` +
        `new file mode 100644\n` +
        `index 0000000..e69de29\n`;
    } else {
      const content = raw.toString("utf8");
      const endsWithNewline = content.endsWith("\n");
      const lines = (endsWithNewline ? content.slice(0, -1) : content).split("\n");
      const added = lines.map((l) => `+${l}`).join("\n");
      hunkText =
        `diff --git ${qA} ${qB}\n` +
        `new file mode 100644\n` +
        `--- /dev/null\n` +
        `+++ ${qB}\n` +
        `@@ -0,0 +1,${lines.length} @@\n` +
        `${added}\n` +
        (endsWithNewline ? "" : "\\ No newline at end of file\n");
    }
    let buf = Buffer.from(hunkText, "utf8");
    // Enforce `totalCap` even on the FIRST chunk (prevents 2x newline expansion from exceeding totalCap).
    if (totalBytes + buf.byteLength > totalCap) {
      previewTruncated = true;
      if (chunks.length === 0) {
        const notice = Buffer.from(
          `diff --git ${qA} ${qB}\nnew file mode 100644\n--- /dev/null\n+++ ${qB}\n@@ -0,0 +1,1 @@\n+[untracked file omitted from inline preview: rendered hunk ${buf.byteLength} bytes exceeds ${totalCap} byte total cap]\n`,
          "utf8",
        );
        chunks.push(notice);
        totalBytes += notice.byteLength;
        omittedCount += Math.max(0, candidates.length - idx - 1);
      } else {
        omittedCount += candidates.length - idx;
      }
      break;
    }
    chunks.push(buf);
    totalBytes += buf.byteLength;
  }

  if (omittedCount > 0) {
    previewTruncated = true;
    const footer = Buffer.from(
      `# [untracked preview truncated: ${omittedCount} file(s) omitted; pass path=<file> to inspect individual untracked files]\n`,
      "utf8",
    );
    chunks.push(footer);
    totalBytes += footer.byteLength;
  }

  return {
    buffer: chunks.length ? Buffer.concat(chunks, totalBytes) : Buffer.alloc(0),
    previewTruncated,
    previewOmittedCount: omittedCount,
  };
}

async function streamGitDiff(
  cwd: string,
  baseCommit: string,
  opts?: { path?: string; offset?: number; maxBytes?: number; syntheticSuffix?: Buffer },
): Promise<{ diff: string; diffBytes: number; truncated: boolean; diffSha256: string; offset: number; nextOffset: number | null }> {
  const targetOffset = Math.max(0, opts?.offset ?? 0);
  const maxBytes = opts?.maxBytes ?? MAX_DIFF_BYTES;
  const gitArgs = opts?.path ? ["diff", baseCommit, "--", opts.path] : ["diff", baseCommit, "--"];
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("git", gitArgs, {
      cwd,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    const hash = createHash("sha256");
    const previewChunks: Buffer[] = [];
    let previewBytes = 0;
    let diffBytes = 0;
    let stderrText = "";
    let settled = false;

    const appendChunk = (chunk: Buffer) => {
      if (chunk.byteLength === 0) return;
      hash.update(chunk);
      const chunkStart = diffBytes;
      const chunkEnd = diffBytes + chunk.byteLength;
      diffBytes = chunkEnd;
      if (maxBytes > 0 && previewBytes < maxBytes && chunkEnd > targetOffset) {
        const localStart = Math.max(0, targetOffset - chunkStart);
        const remaining = maxBytes - previewBytes;
        const slice = chunk.subarray(localStart, Math.min(chunk.byteLength, localStart + remaining));
        if (slice.byteLength > 0) {
          previewChunks.push(Buffer.from(slice));
          previewBytes += slice.byteLength;
        }
      }
    };

    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    };

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finishError(new Error("git_command_failed:diff:timeout"));
    }, 30_000);

    child.stdout.on("data", appendChunk);

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrText.length < 512) {
        stderrText += chunk.toString("utf8").slice(0, 512 - stderrText.length);
      }
    });

    child.on("error", (err) => {
      finishError(new Error(`git_command_failed:diff:${err.message.slice(0, 240)}`));
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        const detail = stderrText.trim() || `exit=${code ?? "null"} signal=${signal ?? "null"}`;
        rejectPromise(new Error(`git_command_failed:diff:${detail.slice(0, 240)}`));
        return;
      }
      if (opts?.syntheticSuffix && opts.syntheticSuffix.byteLength > 0) {
        appendChunk(opts.syntheticSuffix);
      }
      const rawPreview = Buffer.concat(previewChunks, previewBytes);
      // Skip any leading UTF-8 continuation bytes (0x80..0xBF) if offset landed mid-codepoint.
      let leadSkip = 0;
      if (targetOffset > 0) {
        while (leadSkip < rawPreview.byteLength && (rawPreview[leadSkip]! & 0xc0) === 0x80) leadSkip += 1;
      }
      const trimmedStart = leadSkip > 0 ? rawPreview.subarray(leadSkip) : rawPreview;
      const hasMore = targetOffset + rawPreview.byteLength < diffBytes;
      const safePreview = hasMore ? trimTrailingIncompleteUtf8(trimmedStart) : trimmedStart;
      const consumedBytes = leadSkip + safePreview.byteLength;
      const truncated = diffBytes > targetOffset + consumedBytes || targetOffset > 0;
      const nextOffset = hasMore && consumedBytes > 0 ? targetOffset + consumedBytes : null;
      resolvePromise({
        diff: safePreview.toString("utf8"),
        diffBytes,
        truncated,
        diffSha256: hash.digest("hex"),
        offset: targetOffset,
        nextOffset,
      });
    });
  });
}

function parseNumstatZ(raw: string): Map<string, { additions: number | null; deletions: number | null }> {
  const out = new Map<string, { additions: number | null; deletions: number | null }>();
  if (!raw) return out;
  const parts = raw.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    const t1 = entry.indexOf("\t");
    const t2 = t1 >= 0 ? entry.indexOf("\t", t1 + 1) : -1;
    if (t1 < 0 || t2 < 0) continue;
    const addRaw = entry.slice(0, t1);
    const delRaw = entry.slice(t1 + 1, t2);
    const pathPart = entry.slice(t2 + 1);
    const parseCount = (v: string) => {
      if (v === "-") return null;
      const n = Number.parseInt(v, 10);
      return Number.isNaN(n) ? null : n;
    };
    const stat = { additions: parseCount(addRaw), deletions: parseCount(delRaw) };
    if (pathPart.length === 0) {
      // Git `--numstat -z` rename/copy format: `<add>\t<del>\t\0<old_path>\0<new_path>\0`.
      const newPath = parts[i + 2];
      i += 2;
      if (newPath) out.set(newPath, stat);
    } else {
      out.set(pathPart, stat);
    }
  }
  return out;
}

function parseWorktreeListPorcelain(raw: string): Array<{ path: string; canonicalPath: string; prunable: boolean }> {
  const entries: Array<{ path: string; canonicalPath: string; prunable: boolean }> = [];
  const blocks = raw.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const lines = block
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) continue;
    let wtPath = "";
    let prunable = false;
    for (const line of lines) {
      if (line.startsWith("worktree ")) wtPath = line.slice("worktree ".length).trim();
      else if (line === "prunable" || line.startsWith("prunable ")) prunable = true;
    }
    if (!wtPath) continue;
    const canonicalPath = existsSync(wtPath) ? realpathSync(wtPath) : resolve(wtPath);
    entries.push({ path: wtPath, canonicalPath, prunable });
  }
  return entries;
}

export const worktreeRegisterSchema = z.strictObject({
  repoRoot: z.string().min(1).max(1024),
  isolationRoot: z.string().min(1).max(1024),
  worktreePath: z.string().min(1).max(1024),
  baseCommit: z.string().regex(GIT_SHA_RE).optional(),
  boundSessionId: id.optional(),
  boundWorkId: id.optional(),
  boundStepId: id.optional(),
});

export const worktreeCreateSchema = z.strictObject({
  repoRoot: z.string().min(1).max(1024),
  isolationRoot: z.string().min(1).max(1024),
  slug: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/),
  branch: z.string().min(1).max(96).optional(),
  baseCommit: z.string().regex(GIT_SHA_RE).optional(),
  boundSessionId: id.optional(),
  boundWorkId: id.optional(),
  boundStepId: id.optional(),
});

export const worktreeBindSchema = z.strictObject({
  worktreeId: id,
  boundSessionId: id.nullable().optional(),
  boundWorkId: id.nullable().optional(),
  boundStepId: id.nullable().optional(),
});

const registerSchema = worktreeRegisterSchema;
const createSchema = worktreeCreateSchema;
const bindSchema = worktreeBindSchema;

export const rebindSchema = z.strictObject({
  worktreeId: id,
  toSessionId: id,
  workId: id.optional(),
  stepId: id.optional(),
});

export const ensureManagedSchema = z.strictObject({
  repoRoot: id,
  isolationRoot: id,
  workId: id,
  stepId: id,
  sessionId: id,
  slug: z.string().trim().min(1).max(64).regex(/^[a-zA-Z0-9._-]+$/).optional(),
  baseCommit: z.string().regex(GIT_SHA_RE).optional(),
});

export const cleanupManagedSchema = z.strictObject({
  workId: id,
});

export class WorktreeRegistry {
  private readonly records: Map<string, ManagedWorktree>;
  /** Live in-process removal/reconciliation fence; never inherited across process restarts (B2-CX-01c). */
  private readonly activeRemovals = new Set<string>();

  constructor(
    private readonly host: Host,
    private readonly works: Map<string, Work>,
    private readonly acceptance: WorkAcceptance,
  ) {
    this.records = host.store.records<ManagedWorktree>("work.worktrees");
  }

  private toView(wt: ManagedWorktree): WorktreeView {
    const liveRemoving = this.activeRemovals.has(wt.id);
    const busy =
      liveRemoving ||
      (wt.status !== "archived" &&
        existsSync(wt.worktreePath) &&
        (workdirSlot(wt.worktreePath)?.busy() ?? false));
    return { ...wt, workdirBusy: busy };
  }

  /**
   * Reconcile an orphaned persisted `status === "removing"` record left behind by an abrupt process crash (B2-CX-01c).
   * Runs under the same `(gitRefLock, dirLease, activeRemovals)` resource boundary against real `git worktree list --porcelain`
   * and filesystem identity — never treating a dead process's persisted state as a live lease, never blindly re-deleting,
   * and pausing on unmounted repos or anomalous identity mismatches.
   */
  private async reconcileOrphanedRemoving(worktreeId: string): Promise<ManagedWorktree> {
    const initial = this.get(worktreeId);
    if (initial.status !== "removing") return initial;
    requireThat(!this.activeRemovals.has(worktreeId), "worktree_removing", 409);
    // Check mount presence before acquiring canonical gitRefLock so an unmounted volume
    // deterministically pauses with `409 worktree_recovery_paused` instead of ENOENT.
    requireThat(existsSync(initial.repoRoot) && existsSync(initial.commonGitDir), "worktree_recovery_paused", 409);

    const gitRefLease =
      tryAcquireGitRefLock(initial.commonGitDir) ?? (await acquireGitRefLock(initial.commonGitDir));
    this.activeRemovals.add(worktreeId);
    let dirLease: ReturnType<typeof reserveWorkdir>;
    try {
      const wt = this.get(worktreeId);
      if (wt.status !== "removing") return wt;

      // Never assume deletion succeeded if the parent repo / commonGitDir itself is unmounted or missing.
      requireThat(existsSync(wt.repoRoot) && existsSync(wt.commonGitDir), "worktree_recovery_paused", 409);
      const repoGit = await resolveGitDirs(wt.repoRoot);
      requireThat(
        repoGit.topLevel === wt.repoRoot && repoGit.commonGitDir === wt.commonGitDir,
        "worktree_recovery_paused",
        409,
      );

      const listRaw = await runGit(wt.repoRoot, ["worktree", "list", "--porcelain"]);
      const entries = parseWorktreeListPorcelain(listRaw);
      const gitEntry = entries.find(
        (e) => e.canonicalPath === wt.worktreePath || resolve(e.path) === wt.worktreePath,
      );
      const pathExists = existsSync(wt.worktreePath);

      // Case 1: Crash happened BEFORE physical deletion — directory still exists and is registered in Git.
      if (gitEntry && !gitEntry.prunable && pathExists) {
        const canonical = realpathSync(wt.worktreePath);
        requireThat(canonical === wt.worktreePath, "worktree_recovery_paused", 409);
        const wtGit = await resolveGitDirs(wt.worktreePath);
        requireThat(
          wtGit.topLevel === wt.worktreePath && wtGit.commonGitDir === wt.commonGitDir,
          "worktree_recovery_paused",
          409,
        );
        dirLease = reserveWorkdir(wt.worktreePath);
        requireThat(dirLease, "workdir_busy", 409);
        const statusRaw = await runGit(wt.worktreePath, ["status", "--porcelain=v1", "-z", "-uall"]);
        const { dirty } = parsePorcelainZ(statusRaw);
        const nextStatus: ManagedWorktree["status"] = dirty ? "dirty" : "active";
        return this.host.store.command(this.host.bus, (tx) => {
          const cur = this.get(worktreeId);
          if (cur.status !== "removing") return cur;
          const restored: ManagedWorktree = {
            ...cur,
            status: nextStatus,
            updatedAt: new Date().toISOString(),
          };
          this.host.store.putRecord(tx, "work.worktrees", restored.id, restored);
          put(tx, this.records, restored.id, restored);
          return restored;
        });
      }

      // Case 2: Crash happened AFTER physical deletion — directory is gone AND Git has already unregistered it.
      // If Git still lists this worktree (even marked `prunable`, e.g. on an unmounted volume), NEVER call
      // repo-wide `git worktree prune` (which would destroy unrelated offline bystander worktrees, contract-check)
      // and NEVER silently mark it `archived`; fall through to `409 worktree_recovery_paused`.
      if (!pathExists && !gitEntry) {
        return this.host.store.command(this.host.bus, (tx) => {
          const cur = this.get(worktreeId);
          if (cur.status !== "removing") return cur;
          const archived: ManagedWorktree = {
            ...cur,
            status: "archived",
            updatedAt: new Date().toISOString(),
          };
          this.host.store.putRecord(tx, "work.worktrees", archived.id, archived);
          put(tx, this.records, archived.id, archived);
          return archived;
        });
      }

      // Case 3: Ambiguous/anomalous state (e.g. path exists on disk but unregistered in Git) -> pause for owner check.
      requireThat(false, "worktree_recovery_paused", 409);
      return wt;
    } finally {
      this.activeRemovals.delete(worktreeId);
      dirLease?.close();
      gitRefLease.close();
    }
  }

  /** Called by daemon recovery (`host.recover` / `tick()`) to converge orphaned crash-interrupted removals idempotently. */
  async reconcileStaleRemovals(): Promise<void> {
    const staleIds: string[] = [];
    for (const wt of this.records.values()) {
      if (wt.status === "removing" && !this.activeRemovals.has(wt.id)) staleIds.push(wt.id);
    }
    for (const worktreeId of staleIds) {
      if (this.host.store.isClosed) return;
      try {
        await this.reconcileOrphanedRemoving(worktreeId);
      } catch {
        // Leave unmounted/busy/anomalous records paused for explicit operator verification.
      }
    }
  }

  list(filter?: { workId?: string; sessionId?: string; status?: ManagedWorktree["status"] }): WorktreeView[] {
    return this.host.withinRead(() => {
      const items: WorktreeView[] = [];
      for (const wt of this.records.values()) {
        if (filter?.workId && wt.boundWorkId !== filter.workId) continue;
        if (filter?.sessionId && wt.boundSessionId !== filter.sessionId) continue;
        if (filter?.status && wt.status !== filter.status) continue;
        items.push(this.toView(wt));
      }
      items.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
      return items;
    });
  }

  get(worktreeId: string): ManagedWorktree {
    const wt = this.records.get(worktreeId);
    requireThat(wt, "unavailable", 404);
    return wt;
  }

  async registerWorktree(input: z.output<typeof registerSchema>): Promise<WorktreeView> {
    const repoRoot = realpathSync(input.repoRoot);
    const worktreePath = assertNoSymlinkEscape(input.isolationRoot, input.worktreePath, true);
    requireThat(worktreePath !== repoRoot, "worktree_cannot_be_repo_root", 422);

    const repoGit = await resolveGitDirs(repoRoot);
    requireThat(repoGit.topLevel === repoRoot, "repo_root_not_git_toplevel", 422);

    const meta = await withGitRefLock(repoGit.commonGitDir, async () => {
      // W14-DEFECT-04 sweep: re-verify repoRoot & worktreePath symlink containment inside gitRefLock.
      requireThat(existsSync(repoRoot) && realpathSync(repoRoot) === repoRoot, "symlink_escape", 403);
      requireThat(assertNoSymlinkEscape(input.isolationRoot, worktreePath, true) === worktreePath, "symlink_escape", 403);
      const wtGit = await resolveGitDirs(worktreePath);
      requireThat(wtGit.commonGitDir === repoGit.commonGitDir, "worktree_repo_mismatch", 422);
      requireThat(wtGit.topLevel === worktreePath, "worktree_path_not_toplevel", 422);
      const headCommit = (await runGit(worktreePath, ["rev-parse", "HEAD"])).trim();
      let baseCommit = headCommit;
      if (input.baseCommit !== undefined) {
        try {
          baseCommit = (
            await runGit(worktreePath, ["rev-parse", "--verify", `${input.baseCommit}^{commit}`])
          ).trim();
        } catch {
          requireThat(false, "invalid_base_commit", 422);
        }
      }
      requireThat(GIT_SHA_RE.test(baseCommit), "invalid_base_commit", 422);
      const branch = (await runGit(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"])).trim() || "HEAD";
      const statusRaw = await runGit(worktreePath, ["status", "--porcelain=v1", "-z", "-uall"]);
      const { dirty } = parsePorcelainZ(statusRaw);
      return { baseCommit, branch, dirty };
    });

    const record = this.host.store.command(this.host.bus, (tx) => {
      for (const existing of this.records.values()) {
        if (existing.status !== "archived" && existing.worktreePath === worktreePath) {
          requireThat(false, "worktree_already_registered", 409);
        }
      }
      const nowIso = new Date().toISOString();
      const wt: ManagedWorktree = {
        id: `wt_${randomUUID().slice(0, 12)}`,
        repoRoot,
        commonGitDir: repoGit.commonGitDir,
        worktreePath,
        branch: meta.branch,
        baseCommit: meta.baseCommit,
        ...(input.boundSessionId ? { boundSessionId: input.boundSessionId } : {}),
        ...(input.boundWorkId ? { boundWorkId: input.boundWorkId } : {}),
        ...(input.boundStepId ? { boundStepId: input.boundStepId } : {}),
        managed: false,
        status: meta.dirty ? "dirty" : "active",
        createdAt: nowIso,
      };
      this.host.store.putRecord(tx, "work.worktrees", wt.id, wt);
      put(tx, this.records, wt.id, wt);
      this.host.bus.moduleChanged("worktree", wt.id);
      return wt;
    });
    return this.toView(record);
  }

  /**
   * Verified, ownership-bounded rollback for a freshly created worktree when SQLite registration fails (`contract-check`).
   * Holds BOTH `gitRefLock(commonGitDir)` AND `reserveWorkdir(worktreePath)` and ONLY removes the directory + branch
   * when ownership, clean status, exact branch checkout, and exact `baseCommit` ref match are ALL proven; uses Git's
   * atomic compare-and-delete (`git update-ref -d refs/heads/<branch> <baseCommit>`) so external commits can NEVER be lost.
   */
  private async rollbackCreatedWorktree(params: {
    repoRoot: string;
    commonGitDir: string;
    isolationRoot: string;
    worktreePath: string;
    branch: string;
    baseCommit: string;
  }): Promise<{ cleaned: boolean; reason?: string }> {
    const { repoRoot, commonGitDir, isolationRoot, worktreePath, branch, baseCommit } = params;
    const refName = `refs/heads/${branch}`;
    if (!existsSync(repoRoot) || !existsSync(commonGitDir)) {
      return { cleaned: false, reason: "repo_unmounted" };
    }
    return withGitRefLock(commonGitDir, async () => {
      if (!existsSync(repoRoot) || !existsSync(commonGitDir)) {
        return { cleaned: false, reason: "repo_unmounted" };
      }
      const repoGit = await resolveGitDirs(repoRoot);
      if (repoGit.topLevel !== repoRoot || repoGit.commonGitDir !== commonGitDir) {
        return { cleaned: false, reason: "repo_identity_changed" };
      }
      if (!existsSync(worktreePath)) {
        return { cleaned: false, reason: "worktree_path_missing" };
      }
      let canonicalPath: string;
      try {
        canonicalPath = assertNoSymlinkEscape(isolationRoot, worktreePath, true);
      } catch {
        return { cleaned: false, reason: "worktree_path_replaced" };
      }
      if (canonicalPath !== worktreePath) {
        return { cleaned: false, reason: "worktree_path_replaced" };
      }
      const dirLease = reserveWorkdir(worktreePath);
      if (!dirLease) {
        return { cleaned: false, reason: "workdir_busy" };
      }
      try {
        const wtGit = await resolveGitDirs(worktreePath);
        if (wtGit.topLevel !== worktreePath || wtGit.commonGitDir !== commonGitDir) {
          return { cleaned: false, reason: "worktree_identity_changed" };
        }
        const entries = parseWorktreeListPorcelain(await runGit(repoRoot, ["worktree", "list", "--porcelain"]));
        const registered = entries.find(
          (e) => !e.prunable && (e.canonicalPath === worktreePath || resolve(e.path) === worktreePath),
        );
        if (!registered) {
          return { cleaned: false, reason: "worktree_unregistered" };
        }
        const statusRaw = await runGit(worktreePath, ["status", "--porcelain=v1", "-z", "-uall"]);
        const { dirty } = parsePorcelainZ(statusRaw);
        if (dirty) {
          return { cleaned: false, reason: "worktree_dirty" };
        }
        const headRef = (await runGit(worktreePath, ["rev-parse", "--symbolic-full-name", "HEAD"])).trim();
        if (headRef !== refName) {
          return { cleaned: false, reason: "branch_changed" };
        }
        const headCommit = (await runGit(worktreePath, ["rev-parse", "HEAD"])).trim();
        if (headCommit !== baseCommit) {
          return { cleaned: false, reason: "branch_advanced" };
        }
        const branchCommit = (await runGit(repoRoot, ["rev-parse", "--verify", refName])).trim();
        if (branchCommit !== baseCommit) {
          return { cleaned: false, reason: "branch_advanced" };
        }
        await runGit(repoRoot, ["worktree", "remove", "--", worktreePath]);
        // Atomic compare-and-delete: Git itself verifies refs/heads/<branch> === baseCommit at lock time.
        await runGit(repoRoot, ["update-ref", "-d", refName, baseCommit]);
        return { cleaned: true };
      } finally {
        dirLease.close();
      }
    });
  }

  async createWorktree(input: z.output<typeof createSchema>): Promise<WorktreeView> {
    const repoRoot = realpathSync(input.repoRoot);
    const branch = input.branch ?? `keelbay/wt-${input.slug}`;
    validateBranchName(branch);
    const targetPath = assertNoSymlinkEscape(input.isolationRoot, resolve(input.isolationRoot, input.slug), false);
    requireThat(!lstatSync(targetPath, { throwIfNoEntry: false }), "worktree_path_exists", 409);
    requireThat(targetPath !== repoRoot, "worktree_cannot_be_repo_root", 422);

    const repoGit = await resolveGitDirs(repoRoot);
    requireThat(repoGit.topLevel === repoRoot, "repo_root_not_git_toplevel", 422);

    const created = await withGitRefLock(repoGit.commonGitDir, async () => {
      // W14-DEFECT-04 sweep: re-verify repoRoot, targetPath non-existence & isolation containment inside gitRefLock.
      requireThat(existsSync(repoRoot) && realpathSync(repoRoot) === repoRoot, "symlink_escape", 403);
      const lockedTarget = assertNoSymlinkEscape(input.isolationRoot, resolve(input.isolationRoot, input.slug), false);
      requireThat(lockedTarget === targetPath, "symlink_escape", 403);
      requireThat(!lstatSync(lockedTarget, { throwIfNoEntry: false }), "worktree_path_exists", 409);
      let baseCommit = "";
      try {
        baseCommit = (
          await runGit(repoRoot, ["rev-parse", "--verify", `${input.baseCommit ?? "HEAD"}^{commit}`])
        ).trim();
      } catch {
        requireThat(false, "invalid_base_commit", 422);
      }
      requireThat(GIT_SHA_RE.test(baseCommit), "invalid_base_commit", 422);
      await runGit(repoRoot, ["worktree", "add", "-b", branch, "--", targetPath, baseCommit]);
      const canonicalWorktree = assertNoSymlinkEscape(input.isolationRoot, targetPath, true);
      return { baseCommit, canonicalWorktree };
    });

    let record: ManagedWorktree;
    try {
      record = this.host.store.command(this.host.bus, (tx) => {
        const nowIso = new Date().toISOString();
        const wt: ManagedWorktree = {
          id: `wt_${randomUUID().slice(0, 12)}`,
          repoRoot,
          commonGitDir: repoGit.commonGitDir,
          worktreePath: created.canonicalWorktree,
          branch,
          baseCommit: created.baseCommit,
          ...(input.boundSessionId ? { boundSessionId: input.boundSessionId } : {}),
          ...(input.boundWorkId ? { boundWorkId: input.boundWorkId } : {}),
          ...(input.boundStepId ? { boundStepId: input.boundStepId } : {}),
          managed: true,
          status: "active",
          createdAt: nowIso,
        };
        this.host.store.putRecord(tx, "work.worktrees", wt.id, wt);
        put(tx, this.records, wt.id, wt);
        this.host.bus.moduleChanged("worktree", wt.id);
        return wt;
      });
    } catch (err) {
      let rollbackOutcome: { cleaned: boolean; reason?: string } = { cleaned: false, reason: "rollback_failed" };
      try {
        rollbackOutcome = await this.rollbackCreatedWorktree({
          repoRoot,
          commonGitDir: repoGit.commonGitDir,
          isolationRoot: input.isolationRoot,
          worktreePath: created.canonicalWorktree,
          branch,
          baseCommit: created.baseCommit,
        });
      } catch (rbErr) {
        const rbMsg = rbErr instanceof Error ? rbErr.message : String(rbErr);
        rollbackOutcome = { cleaned: false, reason: `rollback_failed:${rbMsg.slice(0, 120)}` };
      }
      if (!rollbackOutcome.cleaned && err instanceof Error) {
        const recovery = {
          preserved: true,
          reason: rollbackOutcome.reason ?? "unverified_ownership",
          worktreePath: created.canonicalWorktree,
          branch,
          baseCommit: created.baseCommit,
          recoverWith: "keelbay_worktree_register",
        };
        (err as Error & { worktreeRecovery?: typeof recovery }).worktreeRecovery = recovery;
        err.message =
          `${err.message} [worktree_preserved:${recovery.reason}; path=${recovery.worktreePath}; ` +
          `branch=${recovery.branch}; baseCommit=${recovery.baseCommit}; recover=${recovery.recoverWith}]`;
      }
      throw err;
    }
    return this.toView(record);
  }

  async bind(input: z.output<typeof bindSchema>): Promise<WorktreeView> {
    const pre = this.get(input.worktreeId);
    if (pre.status === "removing") {
      if (this.activeRemovals.has(pre.id)) requireThat(false, "worktree_removing", 409);
      await this.reconcileOrphanedRemoving(pre.id);
    }
    const updated = this.host.store.command(this.host.bus, (tx) => {
      const existing = this.get(input.worktreeId);
      requireThat(existing.status !== "archived", "worktree_archived", 409);
      requireThat(existing.status !== "removing", "worktree_removing", 409);
      requireThat(existsSync(existing.worktreePath), "worktree_path_missing", 404);
      requireThat(realpathSync(existing.worktreePath) === existing.worktreePath, "symlink_escape", 403);
      const next: ManagedWorktree = {
        ...existing,
        updatedAt: new Date().toISOString(),
      };
      if (input.boundSessionId !== undefined) {
        if (input.boundSessionId === null) delete next.boundSessionId;
        else next.boundSessionId = input.boundSessionId;
      }
      if (input.boundWorkId !== undefined) {
        if (input.boundWorkId === null) delete next.boundWorkId;
        else next.boundWorkId = input.boundWorkId;
      }
      if (input.boundStepId !== undefined) {
        if (input.boundStepId === null) delete next.boundStepId;
        else next.boundStepId = input.boundStepId;
      }
      this.host.store.putRecord(tx, "work.worktrees", next.id, next);
      put(tx, this.records, next.id, next);
      this.host.bus.moduleChanged("worktree", next.id);
      return next;
    });
    return this.toView(updated);
  }

  /**
   * Single shared live-worktree guard (`W14-DEFECT-04`): validates active lifecycle status, path presence,
   * canonical non-symlink identity, and (when called inside `withGitRefLock`) unchanged `commonGitDir`.
   */
  private assertLiveWorktreeInsideLock(worktreeId: string, expectedCommonGitDir?: string): ManagedWorktree {
    const wt = this.get(worktreeId);
    requireThat(wt.status !== "archived", "worktree_archived", 409);
    requireThat(wt.status !== "removing", "worktree_removing", 409);
    if (expectedCommonGitDir !== undefined) {
      requireThat(wt.commonGitDir === expectedCommonGitDir, "worktree_changed", 409);
    }
    requireThat(existsSync(wt.worktreePath), "worktree_path_missing", 404);
    const canonical = realpathSync(wt.worktreePath);
    requireThat(canonical === wt.worktreePath, "symlink_escape", 403);
    return wt;
  }

  async diff(worktreeId: string): Promise<WorktreeDiffReport> {
    // Strictly read-only: NEVER trigger crash-recovery mutations or status write-backs on GET/MCP read (ui-check / UX-B2-03).
    const preWt = this.assertLiveWorktreeInsideLock(worktreeId);

    return withGitRefLock(preWt.commonGitDir, async () => {
      // W14-DEFECT-04: Re-fetch record and re-validate status/path/realpath INSIDE `withGitRefLock`.
      const wt = this.assertLiveWorktreeInsideLock(worktreeId, preWt.commonGitDir);
      const headCommit = (await runGit(wt.worktreePath, ["rev-parse", "HEAD"])).trim();
      const statusRaw = await runGit(wt.worktreePath, ["status", "--porcelain=v1", "-z", "-uall"]);
      const { statusByPath, untracked, dirty } = parsePorcelainZ(statusRaw);
      const numstatRaw = await runGit(wt.worktreePath, ["diff", "--numstat", "-z", wt.baseCommit, "--"]);
      const stats = parseNumstatZ(numstatRaw);
      const sortedUntracked = [...untracked].sort();
      const synthetic = buildUntrackedSyntheticDiff(wt.worktreePath, sortedUntracked);
      const { diff: diffText, diffBytes, truncated: streamTruncated, diffSha256 } = await streamGitDiff(
        wt.worktreePath,
        wt.baseCommit,
        { syntheticSuffix: synthetic.buffer },
      );
      const truncated = streamTruncated || synthetic.previewTruncated;

      const allPaths = new Set<string>([...statusByPath.keys(), ...stats.keys()]);
      const files: WorktreeDiffFile[] = [...allPaths].sort().map((path) => {
        const st = stats.get(path);
        return {
          path,
          status: statusByPath.get(path) ?? "M",
          additions: st ? st.additions : null,
          deletions: st ? st.deletions : null,
        };
      });
      const untrackedTotal = sortedUntracked.length;
      const untrackedTruncated = untrackedTotal > MAX_UNTRACKED_FILES;
      const boundedUntracked = untrackedTruncated ? sortedUntracked.slice(0, MAX_UNTRACKED_FILES) : sortedUntracked;
      const untrackedOmittedCount = Math.max(0, untrackedTotal - boundedUntracked.length);

      return {
        worktreeId: wt.id,
        repoRoot: wt.repoRoot,
        commonGitDir: wt.commonGitDir,
        worktreePath: wt.worktreePath,
        branch: wt.branch,
        baseCommit: wt.baseCommit,
        headCommit,
        dirty,
        aheadOfBase: headCommit !== wt.baseCommit,
        workdirBusy: workdirSlot(wt.worktreePath)?.busy() ?? false,
        files,
        untracked: boundedUntracked,
        untrackedTotal,
        untrackedTruncated,
        untrackedOmittedCount,
        ...(synthetic.previewTruncated
          ? {
              untrackedPreviewTruncated: true,
              untrackedPreviewOmittedCount: synthetic.previewOmittedCount,
            }
          : {}),
        diff: diffText,
        diffBytes,
        truncated,
        diffSha256,
        observedAt: new Date().toISOString(),
      };
    });
  }

  private isWorkEffectivelyAccepted(w: Work): boolean {
    return this.host.inspect(() => w.steps.length > 0 && Boolean(this.acceptance.adopted(w)));
  }

  private hasUnacceptedBoundWork(wt: ManagedWorktree): boolean {
    if (!wt.boundWorkId) return false;
    const w = this.works.get(wt.boundWorkId);
    if (!w || w.control === "cancelled") return false;
    return !this.isWorkEffectivelyAccepted(w);
  }

  async removeWorktree(worktreeId: string, opts: { confirmOwner?: boolean } = {}): Promise<WorktreeView> {
    requireThat(opts.confirmOwner === true, "owner_confirmation_required", 403);
    let initial = this.get(worktreeId);
    if (initial.status === "archived") return this.toView(initial);
    if (initial.status === "removing") {
      if (this.activeRemovals.has(worktreeId)) requireThat(false, "worktree_removing", 409);
      initial = await this.reconcileOrphanedRemoving(worktreeId);
      if (initial.status === "archived") return this.toView(initial);
    }

    // Fixed global lock ordering & atomic bind-vs-remove barrier (contract-check / B2-CX-01b / B2-CX-01c / contract-check):
    // 1. Check parent repo mount presence before acquiring `gitRefLock(commonGitDir)` FIRST, register `activeRemovals`,
    //    then exclusive `dirLease = reserveWorkdir(worktreePath)` SECOND.
    // 2. If the worktree path is missing on disk while Git still lists it (e.g. unmounted volume), pause with
    //    `409 worktree_recovery_paused` instead of blindly marking `archived` or running repo-wide `git worktree prune`.
    // 3. Atomically fence `status = "removing"` inside `host.store.command` BEFORE async `git worktree remove -- <path>`.
    // 4. Hold `dirLease` continuously until `git worktree remove -- <path>` finishes; on error ONLY restore `prevStatus`
    //    when both `fencedPath` and `fencedRepoRoot` still exist on disk (NEVER blindly mark `archived` in `catch`).
    requireThat(existsSync(initial.repoRoot) && existsSync(initial.commonGitDir), "worktree_recovery_paused", 409);
    const gitRefLease =
      tryAcquireGitRefLock(initial.commonGitDir) ?? (await acquireGitRefLock(initial.commonGitDir));
    this.activeRemovals.add(worktreeId);
    let dirLease: ReturnType<typeof reserveWorkdir>;
    let enteredRemoving = false;
    let prevStatus: ManagedWorktree["status"] = "active";
    let fencedPath = initial.worktreePath;
    let fencedRepoRoot = initial.repoRoot;
    try {
      const current = this.get(worktreeId);
      if (current.status === "archived") return this.toView(current);
      requireThat(current.status !== "removing", "worktree_removing", 409);
      requireThat(existsSync(current.repoRoot) && existsSync(current.commonGitDir), "worktree_recovery_paused", 409);
      fencedPath = current.worktreePath;
      fencedRepoRoot = current.repoRoot;

      if (existsSync(current.worktreePath)) {
        const canonical = realpathSync(current.worktreePath);
        requireThat(canonical === current.worktreePath, "symlink_escape", 403);
        dirLease = reserveWorkdir(current.worktreePath);
        requireThat(dirLease, "workdir_busy", 409);
      } else {
        const repoGit = await resolveGitDirs(current.repoRoot);
        requireThat(
          repoGit.topLevel === current.repoRoot && repoGit.commonGitDir === current.commonGitDir,
          "worktree_recovery_paused",
          409,
        );
        const entries = parseWorktreeListPorcelain(
          await runGit(current.repoRoot, ["worktree", "list", "--porcelain"]),
        );
        const stillRegistered = entries.some(
          (e) => e.canonicalPath === current.worktreePath || resolve(e.path) === current.worktreePath,
        );
        requireThat(!stillRegistered, "worktree_recovery_paused", 409);
      }

      // Atomic transition `active|dirty -> removing` serialized with `bind()` under the single SQLite writer
      // BEFORE any async git command executes on a live worktree (B2-CX-01b).
      const fenced = this.host.store.command(this.host.bus, (tx) => {
        const live = this.get(worktreeId);
        if (live.status === "archived") return { alreadyArchived: true as const, record: live };
        requireThat(live.status !== "removing", "worktree_removing", 409);
        requireThat(live.worktreePath === fencedPath, "worktree_changed", 409);
        requireThat(!this.hasUnacceptedBoundWork(live), "dirty_worktree_protected", 409);
        prevStatus = live.status;
        const next: ManagedWorktree = {
          ...live,
          status: "removing",
          updatedAt: new Date().toISOString(),
        };
        this.host.store.putRecord(tx, "work.worktrees", next.id, next);
        put(tx, this.records, next.id, next);
        return { alreadyArchived: false as const, record: next };
      });
      if (fenced.alreadyArchived) return this.toView(fenced.record);
      enteredRemoving = true;

      const wt = fenced.record;
      requireThat(existsSync(wt.repoRoot) && existsSync(wt.commonGitDir), "worktree_recovery_paused", 409);
      const repoGit = await resolveGitDirs(wt.repoRoot);
      requireThat(
        repoGit.topLevel === wt.repoRoot && repoGit.commonGitDir === wt.commonGitDir,
        "worktree_recovery_paused",
        409,
      );
      if (existsSync(wt.worktreePath)) {
        const statusRaw = await runGit(wt.worktreePath, ["status", "--porcelain=v1", "-z", "-uall"]);
        const { dirty } = parsePorcelainZ(statusRaw);
        requireThat(!dirty, "dirty_worktree_protected", 409);
        const headCommit = (await runGit(wt.worktreePath, ["rev-parse", "HEAD"])).trim();
        // contract-check: Re-verify live effective acceptance AFTER async git checks and RIGHT BEFORE
        // invoking `git worktree remove` across BOTH ahead-of-base and at-base paths so an
        // interleaved revocation/revision during `removing` keeps the directory intact and restores `prevStatus`.
        const liveRecord = this.records.get(worktreeId) ?? wt;
        requireThat(!this.hasUnacceptedBoundWork(liveRecord), "dirty_worktree_protected", 409);
        const boundWork = liveRecord.boundWorkId ? this.works.get(liveRecord.boundWorkId) : undefined;
        const accepted = Boolean(boundWork && this.isWorkEffectivelyAccepted(boundWork));
        requireThat(headCommit === liveRecord.baseCommit || accepted, "dirty_worktree_protected", 409);

        if (liveRecord.managed) {
          await runGit(liveRecord.repoRoot, ["worktree", "remove", "--", liveRecord.worktreePath]);
        }
      } else {
        const entries = parseWorktreeListPorcelain(
          await runGit(wt.repoRoot, ["worktree", "list", "--porcelain"]),
        );
        const stillRegistered = entries.some(
          (e) => e.canonicalPath === wt.worktreePath || resolve(e.path) === wt.worktreePath,
        );
        requireThat(!stillRegistered, "worktree_recovery_paused", 409);
        const liveRecord = this.records.get(worktreeId) ?? wt;
        requireThat(!this.hasUnacceptedBoundWork(liveRecord), "dirty_worktree_protected", 409);
      }

      const archived = this.host.store.command(this.host.bus, (tx) => {
        const cur = this.get(worktreeId);
        const next: ManagedWorktree = {
          ...cur,
          status: "archived",
          updatedAt: new Date().toISOString(),
        };
        this.host.store.putRecord(tx, "work.worktrees", next.id, next);
        put(tx, this.records, next.id, next);
        this.host.bus.moduleChanged("worktree", next.id);
        return next;
      });
      enteredRemoving = false;
      return this.toView(archived);
    } catch (err) {
      if (enteredRemoving) {
        try {
          // Only restore `prevStatus` when both target directory and parent repo remain intact on disk;
          // NEVER blindly mark `archived` on error — leave `removing` for verified reconciliation.
          if (existsSync(fencedPath) && existsSync(fencedRepoRoot)) {
            this.host.store.command(this.host.bus, (tx) => {
              const cur = this.records.get(worktreeId);
              if (!cur || cur.status !== "removing") return;
              const restored: ManagedWorktree = {
                ...cur,
                status: prevStatus,
                updatedAt: new Date().toISOString(),
              };
              this.host.store.putRecord(tx, "work.worktrees", restored.id, restored);
              put(tx, this.records, restored.id, restored);
            });
          }
        } catch {
          // Preserve original error if store is already closing.
        }
      }
      throw err;
    } finally {
      this.activeRemovals.delete(worktreeId);
      dirLease?.close();
      gitRefLease.close();
    }
  }

  /** Automatic `managed: true` worktree provisioning (managed worktrees): reuses an active managed worktree
   * already bound to `(workId, stepId)` or creates a fresh isolated worktree serialized via `gitRefLock`. */
  async ensureManagedForStep(input: z.output<typeof ensureManagedSchema>): Promise<WorktreeView> {
    const existing = [...this.records.values()].find(
      (wt) =>
        wt.managed &&
        wt.status !== "archived" &&
        wt.status !== "removing" &&
        wt.boundWorkId === input.workId &&
        wt.boundStepId === input.stepId,
    );
    if (existing) {
      if (existing.boundSessionId !== input.sessionId) {
        return this.rebind({
          worktreeId: existing.id,
          toSessionId: input.sessionId,
          workId: input.workId,
          stepId: input.stepId,
        });
      }
      return this.toView(existing);
    }
    const rawSlug = input.slug ?? `${input.workId.slice(-8)}-${input.stepId}`.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 48);
    return this.createWorktree({
      repoRoot: input.repoRoot,
      isolationRoot: input.isolationRoot,
      slug: rawSlug,
      baseCommit: input.baseCommit,
      boundSessionId: input.sessionId,
      boundWorkId: input.workId,
      boundStepId: input.stepId,
    });
  }

  /** Cross-host crash takeover rebind (cross-host recovery): validates the replacement host session is active &
   * enabled (non-reader), checks the worktree path is intact with zero symlink escapes, and atomically updates
   * `boundSessionId` while preserving all uncommitted/committed git state on disk. */
  async rebind(input: z.output<typeof rebindSchema>): Promise<WorktreeView> {
    const targetSession = this.host.bus.sessions.get(input.toSessionId);
    requireThat(
      targetSession && !targetSession.archivedAt && targetSession.communicationEnabled && targetSession.provider !== "reader",
      "target_session_unavailable",
      404,
    );
    return this.bind({
      worktreeId: input.worktreeId,
      boundSessionId: input.toSessionId,
      ...(input.workId !== undefined ? { boundWorkId: input.workId } : {}),
      ...(input.stepId !== undefined ? { boundStepId: input.stepId } : {}),
    });
  }

  /** Synchronous transactional rebind called when `WorkRecovery.reassign` moves an active step to another host session. */
  rebindBoundStep(workId: string, stepId: string, toSessionId: string): number {
    const targetSession = this.host.bus.sessions.get(toSessionId);
    if (!targetSession || targetSession.archivedAt || !targetSession.communicationEnabled || targetSession.provider === "reader") {
      return 0;
    }
    let rebound = 0;
    for (const wt of [...this.records.values()]) {
      if (wt.status === "archived" || wt.status === "removing") continue;
      if (wt.boundWorkId !== workId || wt.boundStepId !== stepId) continue;
      if (wt.boundSessionId === toSessionId) continue;
      if (!existsSync(wt.worktreePath) || realpathSync(wt.worktreePath) !== wt.worktreePath) continue;
      this.host.store.command(this.host.bus, (tx) => {
        const cur = this.records.get(wt.id);
        if (!cur || cur.status === "archived" || cur.status === "removing") return;
        const next: ManagedWorktree = {
          ...cur,
          boundSessionId: toSessionId,
          updatedAt: new Date().toISOString(),
        };
        this.host.store.putRecord(tx, "work.worktrees", next.id, next);
        put(tx, this.records, next.id, next);
        this.host.bus.moduleChanged("worktree", next.id);
        rebound += 1;
      });
    }
    return rebound;
  }

  /** Automatic post-acceptance cleanup for `managed: true` worktrees bound to `workId`:
   * NEVER touches user-precreated `managed: false` worktrees, and preserves the full `contract-check`
   * double-check (`WorkAcceptance.adopted(w)` + `dirty_worktree_protected`)! */
  async autoCleanupManaged(workId: string): Promise<{
    workId: string;
    removed: string[];
    protected: Array<{ worktreeId: string; reason: string }>;
  }> {
    const candidates = [...this.records.values()].filter(
      (wt) => wt.boundWorkId === workId && wt.status !== "archived",
    );
    const removed: string[] = [];
    const protectedList: Array<{ worktreeId: string; reason: string }> = [];
    for (const wt of candidates) {
      if (!wt.managed) {
        protectedList.push({ worktreeId: wt.id, reason: "unmanaged_worktree_preserved" });
        continue;
      }
      try {
        await this.removeWorktree(wt.id, { confirmOwner: true });
        removed.push(wt.id);
      } catch (err) {
        protectedList.push({
          worktreeId: wt.id,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { workId, removed, protected: protectedList };
  }

  async diffSlice(
    worktreeId: string,
    opts?: { path?: string; includePatch?: boolean; offset?: number; maxBytes?: number },
  ) {
    const preWt = this.assertLiveWorktreeInsideLock(worktreeId);
    const explicitPatch = opts?.path !== undefined || opts?.includePatch === true;
    const explicitSummaryOnly = opts?.includePatch === false && !opts?.path;
    const maxBytes = explicitPatch
      ? Math.min(14 * 1024, Math.max(256, opts?.maxBytes ?? 10 * 1024))
      : explicitSummaryOnly
        ? 0
        : 8 * 1024;
    const offset = Math.max(0, opts?.offset ?? 0);

    if (opts?.path !== undefined) {
      requireThat(!opts.path.includes("\0"), "invalid_path", 422);
    }
    const normFilterPath = normalizeDiffFilterPath(opts?.path);
    return withGitRefLock(preWt.commonGitDir, async () => {
      // W14-DEFECT-04: Re-fetch record and re-validate status/path/realpath INSIDE `withGitRefLock`.
      const wt = this.assertLiveWorktreeInsideLock(worktreeId, preWt.commonGitDir);
      const headCommit = (await runGit(wt.worktreePath, ["rev-parse", "HEAD"])).trim();
      const statusRaw = await runGit(wt.worktreePath, ["status", "--porcelain=v1", "-z", "-uall"]);
      const { statusByPath, untracked, dirty } = parsePorcelainZ(statusRaw);
      const numstatRaw = await runGit(wt.worktreePath, ["diff", "--numstat", "-z", wt.baseCommit, "--"]);
      const stats = parseNumstatZ(numstatRaw);
      const sortedUntracked = [...untracked].sort();
      const synthetic = buildUntrackedSyntheticDiff(wt.worktreePath, sortedUntracked, normFilterPath);
      const streamed = await streamGitDiff(wt.worktreePath, wt.baseCommit, {
        ...(normFilterPath ? { path: normFilterPath } : {}),
        offset,
        maxBytes,
        syntheticSuffix: synthetic.buffer,
      });
      // supply-check: When default (neither path nor includePatch specified) exceeds 8 KiB, switch cleanly
      // to summary-first (diff: "") so large diffs never blow MCP's 16 KiB guardrail while small diffs stay ergonomic.
      const autoSummaryFirst = !explicitPatch && !explicitSummaryOnly && streamed.diffBytes > 8 * 1024;
      const patchIncluded = !explicitSummaryOnly && !autoSummaryFirst && streamed.diffBytes > 0;
      const finalDiff = patchIncluded ? streamed.diff : "";
      const finalTruncated = (patchIncluded ? streamed.truncated : streamed.diffBytes > 0) || synthetic.previewTruncated;
      const finalNextOffset = patchIncluded ? streamed.nextOffset : streamed.diffBytes > 0 ? 0 : null;

      const allPaths = new Set<string>([...statusByPath.keys(), ...stats.keys()]);
      const files: WorktreeDiffFile[] = [...allPaths].sort().map((path) => {
        const st = stats.get(path);
        return {
          path,
          status: statusByPath.get(path) ?? "M",
          additions: st ? st.additions : null,
          deletions: st ? st.deletions : null,
        };
      });
      const untrackedTotal = sortedUntracked.length;
      const untrackedTruncated = untrackedTotal > MAX_UNTRACKED_FILES;
      const boundedUntracked = untrackedTruncated ? sortedUntracked.slice(0, MAX_UNTRACKED_FILES) : sortedUntracked;
      const untrackedOmittedCount = Math.max(0, untrackedTotal - boundedUntracked.length);

      return {
        worktreeId: wt.id,
        branch: wt.branch,
        baseCommit: wt.baseCommit,
        headCommit,
        dirty,
        aheadOfBase: headCommit !== wt.baseCommit,
        workdirBusy: workdirSlot(wt.worktreePath)?.busy() ?? false,
        files,
        untracked: boundedUntracked,
        untrackedTotal,
        untrackedTruncated,
        untrackedOmittedCount,
        ...(synthetic.previewTruncated
          ? {
              untrackedPreviewTruncated: true,
              untrackedPreviewOmittedCount: synthetic.previewOmittedCount,
            }
          : {}),
        ...(normFilterPath ? { path: normFilterPath } : {}),
        diff: finalDiff,
        diffBytes: streamed.diffBytes,
        diffSha256: streamed.diffSha256,
        truncated: finalTruncated,
        patchIncluded,
        offset: streamed.offset,
        nextOffset: finalNextOffset,
        hasMore: finalNextOffset !== null,
      };
    });
  }

  register() {
    this.host.tool(
      "keelbay_worktree_list",
      "List managed or registered isolated Git worktrees with live workdir lease occupancy. Read-only.",
      z.strictObject({
        workId: id.optional(),
        sessionId: id.optional(),
        status: z.enum(["active", "dirty", "removing", "archived"]).optional(),
      }),
      true,
      (_, input) => ({ worktrees: this.list(input) }),
      (actor) => actor === "user",
    );
    this.host.tool(
      "keelbay_worktree_diff",
      "Read-only Git diff for an isolated worktree against its frozen baseCommit. Defaults to a compact summary (files[], diffBytes, diffSha256); pass path (or includePatch=true) with optional offset/maxBytes (<=14 KiB) to page diff hunks on demand.",
      z.strictObject({
        worktreeId: id,
        path: z.string().min(1).max(512).refine((p) => !p.includes("\0"), "invalid_path").optional(),
        includePatch: z.boolean().optional(),
        offset: z.int().nonnegative().optional(),
        maxBytes: z.int().min(256).max(14 * 1024).optional(),
      }),
      true,
      (_, input) => this.diffSlice(input.worktreeId, input),
      (actor) => actor === "user",
    );
    this.host.tool(
      "keelbay_worktree_register",
      "Register a pre-existing isolated Git worktree located strictly inside an authorized isolationRoot.",
      registerSchema,
      false,
      (_, input) => this.registerWorktree(input),
      (actor) => actor === "user",
    );
    this.host.tool(
      "keelbay_worktree_create",
      "Create a new isolated Git worktree under an authorized isolationRoot on a dedicated branch, serialized via gitRefLock.",
      createSchema,
      false,
      (_, input) => this.createWorktree(input),
      (actor) => actor === "user",
    );
    this.host.tool(
      "keelbay_worktree_bind",
      "Bind or unbind a registered worktree to a session, work, or step without touching Git history.",
      bindSchema,
      false,
      (_, input) => this.bind(input),
      (actor) => actor === "user",
    );
    this.host.tool(
      "keelbay_worktree_remove",
      "Safely archive/remove a clean isolated Git worktree after owner confirmation. Rejects dirty or unaccepted worktrees.",
      z.strictObject({ worktreeId: id, confirmOwner: z.literal(true) }),
      false,
      (_, input) => this.removeWorktree(input.worktreeId, { confirmOwner: input.confirmOwner }),
      (actor) => actor === "user",
    );
    this.host.tool(
      "keelbay_worktree_rebind",
      "Rebind an active isolated Git worktree to a replacement host session during cross-host crash takeover while preserving all on-disk git state.",
      rebindSchema,
      false,
      (_, input) => this.rebind(input),
      (actor) => actor === "user",
    );
    this.host.tool(
      "keelbay_worktree_ensure_managed",
      "Create or reuse an automatic managed=true isolated Git worktree for a specific (workId, stepId, sessionId).",
      ensureManagedSchema,
      false,
      (_, input) => this.ensureManagedForStep(input),
      (actor) => actor === "user",
    );
    this.host.tool(
      "keelbay_worktree_cleanup_managed",
      "Auto-cleanup clean, effectively accepted managed=true worktrees bound to workId; preserves dirty, unaccepted, suspended, or unmanaged worktrees.",
      cleanupManagedSchema,
      false,
      (_, input) => this.autoCleanupManaged(input.workId),
      (actor) => actor === "user",
    );
  }
}
