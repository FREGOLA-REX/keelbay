import { randomUUID } from "node:crypto";
import { realpathSync, lstatSync } from "node:fs";
import { join, basename, dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Returns true for SQLite in-memory paths (`:memory:`, `file::memory:...`, or URI `mode=memory`). */
export function isMemorySqlitePath(path: string): boolean {
  // W9-DEFECT-04: Do NOT `.trim()` — SQLite opens `" :memory:"` as a literal disk file, not memory!
  if (path === ":memory:") return true;
  if (!path.startsWith("file:")) return false;
  // release-check: Strip URI `#fragment` before parsing `?query` so `file:mem?mode=memory#frag` is recognized.
  const hashIdx = path.indexOf("#");
  const noFrag = hashIdx >= 0 ? path.slice(0, hashIdx) : path;
  const q = noFrag.indexOf("?");
  const base = q >= 0 ? noFrag.slice(5, q) : noFrag.slice(5);
  if (q >= 0) {
    // W8-DEFECT-02: SQLite URI query parameters follow last-value-wins (`?mode=memory&mode=rwc` opens on disk).
    const params = new URLSearchParams(noFrag.slice(q + 1));
    const modes = params.getAll("mode");
    if (modes.length > 0) return modes[modes.length - 1] === "memory";
  }
  return base === ":memory:";
}

/** A separate rollback-journal database keeps the OS lock, never the application WAL.
 * Never unlink the lock file (doing that creates two independent lock domains).
 * Closing the descriptor, including on SIGKILL, releases ownership. */
export class WriterLease {
  readonly epoch: string = randomUUID();
  private readonly lock?: DatabaseSync;
  private active = true;

  constructor(path: string) {
    // release-check & release-check: In-memory SQLite databases (`:memory:`, `file::memory:`, `mode=memory`)
    // live strictly within this process; never touch the filesystem or create stray `.writer` lockfiles.
    if (isMemorySqlitePath(path)) return;
    if (path.startsWith("file:") || path.trim().startsWith("file:")) {
      throw new Error("Unsupported disk SQLite URI; pass a filesystem path: " + path);
    }
    const dbFile = join(realpathSync(dirname(path)), basename(path));
    const file = lstatSync(dbFile, { throwIfNoEntry: false });
    if (file && (!file.isFile() || file.nlink !== 1)) throw new Error("Expected an unaliased database file: " + dbFile);
    const lockPath = dbFile + ".writer";
    const info = lstatSync(lockPath, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("Invalid writer lock: " + lockPath);
    this.lock = new DatabaseSync(lockPath);
    try {
      // Acquire before any application migration, hydration, recovery or credential rotation.
      this.lock.exec("PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE");
      // W16-OBS-P3-02: Re-verify both `lockPath` AND `dbFile` post-open/post-lock to close local symlink/hardlink swap windows.
      const post = lstatSync(lockPath, { throwIfNoEntry: false });
      if (
        !post ||
        !post.isFile() ||
        post.nlink !== 1 ||
        (info && (post.ino !== info.ino || post.dev !== info.dev))
      ) {
        throw new Error("Invalid writer lock after open: " + lockPath);
      }
      const postDb = lstatSync(dbFile, { throwIfNoEntry: false });
      if (
        (file && !postDb) ||
        (postDb &&
          (!postDb.isFile() ||
            postDb.nlink !== 1 ||
            (file && (postDb.ino !== file.ino || postDb.dev !== file.dev))))
      ) {
        throw new Error("Expected an unaliased database file: " + dbFile);
      }
    } catch (error) {
      this.lock.close();
      if (
        error instanceof Error &&
        (error.message.startsWith("Invalid writer lock") ||
          error.message.startsWith("Expected an unaliased database file"))
      ) {
        throw error;
      }
      throw new Error("Cannot acquire exclusive Keelbay writer for " + dbFile + ". Check for another daemon.", {
        cause: error,
      });
    }
  }

  check(epoch = this.epoch) {
    if (!this.active || epoch !== this.epoch) throw new Error("stale_writer");
  }

  close() {
    if (!this.active) return;
    this.active = false;
    this.lock?.close();
  }
}
