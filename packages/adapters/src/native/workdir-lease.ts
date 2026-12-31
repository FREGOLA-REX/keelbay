import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";

const load = createRequire(import.meta.url);

function directory(dir: string) {
  const stat = statSync(dir, { bigint: true });
  if (!stat.isDirectory()) throw new Error("invalid_workdir");
  return `${stat.dev}-${stat.ino}`;
}

/** A scheduling hint only. Follow aliases and never infer permission from a match. */
export function workdirSlot(dir: string) {
  try {
    const key = directory(dir);
    return {
      key,
      busy() {
        try {
          const lease = reserveWorkdir(dir);
          if (!lease) return true;
          lease.close();
        } catch {
          // Let readiness diagnose permission or identity changes.
        }
        return false;
      },
    };
  } catch {
    // Readiness reports the concrete cause for a missing/inaccessible path.
    return undefined;
  }
}

/**
 * One native writer per actual directory across adapters, aliases and daemon homes.
 * On macOS flock the directory directly. Linux OFD write locks require a writable
 * descriptor, so use a private file named by device/inode outside the checkout.
 * Keep the same open file description in the child as fd 3. Never unlock or unlink
 * it explicitly: closing the last reference also handles a killed parent.
 */
export function reserveWorkdir(dir: string) {
  const cwd = realpathSync(dir);
  const key = directory(cwd);
  // 1.5.5 supports Node-API 9 (Node 22.13). Its package does not ship declarations.
  const { tryLock } = load("fs-native-extensions") as { tryLock(fd: number): boolean };
  let fd: number;
  if (process.platform === "darwin") {
    fd = openSync(cwd, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } else if (process.platform === "linux") {
    const uid = process.getuid!();
    const root = join("/tmp", "keelbay-workdirs-" + uid);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const info = lstatSync(root);
    if (!info.isDirectory() || info.uid !== uid || info.mode & 0o077) throw new Error("unsafe_workdir_lease_root");
    fd = openSync(
      join(root, key),
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      0o600,
    );
  } else {
    throw new Error("workdir_lock_unsupported");
  }
  let active = true;
  function close() {
    if (!active) return;
    active = false;
    closeSync(fd);
  }
  try {
    const file = fstatSync(fd);
    if (process.platform === "linux" && (!file.isFile() || file.nlink !== 1 || file.uid !== process.getuid!()))
      throw new Error("unsafe_workdir_lease");
    if (!tryLock(fd)) {
      close();
      return;
    }
    if (directory(cwd) !== key) throw new Error("workdir_changed");
    return { cwd, key, fd, close };
  } catch (error) {
    close();
    throw error;
  }
}

export type GitRefLease = {
  commonGitDir: string;
  key: string;
  fd: number;
  close(): void;
};

/**
 * Short-lived repo-level kernel lock anchored on `commonGitDir` (the canonical shared `.git`
 * directory returned by `git rev-parse --git-common-dir`).
 * Because `commonGitDir` has a distinct `(dev, ino)` from any working tree checkout or linked
 * worktree, holding this lock serializes shared `.git` ref/metadata commands (`worktree add/remove/prune`,
 * branch creation, diff/status reads) WITHOUT blocking parallel `reserveWorkdir` execution inside
 * distinct isolated worktrees.
 */
export function tryAcquireGitRefLock(commonGitDir: string): GitRefLease | undefined {
  const resolved = realpathSync(commonGitDir);
  const key = directory(resolved);
  const { tryLock } = load("fs-native-extensions") as { tryLock(fd: number): boolean };
  let fd: number;
  if (process.platform === "darwin") {
    fd = openSync(resolved, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } else if (process.platform === "linux") {
    const uid = process.getuid!();
    const root = join("/tmp", "keelbay-gitrefs-" + uid);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const info = lstatSync(root);
    if (!info.isDirectory() || info.uid !== uid || info.mode & 0o077) throw new Error("unsafe_git_ref_lock_root");
    fd = openSync(
      join(root, key),
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      0o600,
    );
  } else {
    throw new Error("git_ref_lock_unsupported");
  }
  let active = true;
  function close() {
    if (!active) return;
    active = false;
    closeSync(fd);
  }
  try {
    const file = fstatSync(fd);
    if (process.platform === "linux" && (!file.isFile() || file.nlink !== 1 || file.uid !== process.getuid!())) {
      throw new Error("unsafe_git_ref_lock");
    }
    if (!tryLock(fd)) {
      close();
      return;
    }
    if (directory(resolved) !== key) throw new Error("git_dir_changed");
    return { commonGitDir: resolved, key, fd, close };
  } catch (error) {
    close();
    throw error;
  }
}

export async function acquireGitRefLock(
  commonGitDir: string,
  options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<GitRefLease> {
  const timeoutMs = Math.max(50, options.timeoutMs ?? 15_000);
  const pollMs = Math.max(5, Math.min(100, options.pollMs ?? 20));
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const lease = tryAcquireGitRefLock(commonGitDir);
    if (lease) return lease;
    if (Date.now() >= deadline) throw new Error("git_ref_lock_timeout");
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

export async function withGitRefLock<T>(
  commonGitDir: string,
  fn: (lease: GitRefLease) => Promise<T> | T,
  options?: { timeoutMs?: number; pollMs?: number },
): Promise<T> {
  const lease = await acquireGitRefLock(commonGitDir, options);
  try {
    return await fn(lease);
  } finally {
    lease.close();
  }
}
