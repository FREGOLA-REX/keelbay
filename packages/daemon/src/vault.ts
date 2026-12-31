import { lstatSync, realpathSync, readdirSync, unlinkSync } from "node:fs";
import { join, basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  WriterLease,
  assertSupportedSchemaVersion,
  preflightSchemaVersion,
} from "@keelbay/core/node";
import { readRegularFile } from "./artifacts.js";
import type { DaemonRuntime } from "./runtime.js";
import { digest, sha } from "./modules/publications.js";
import { requireThat } from "./modules/host.js";
import type { Work } from "./modules/model.js";

const SHA256_HEX = /^[a-f0-9]{64}$/;

/**
 * W18-DEFECT-01: Single-exit idempotent normalizer mapping persisted content digests
 * (`h<64hex>`, bare `<64hex>`, or `sha256:<64hex>`) to the vault blob filename `h<64hex>`.
 */
export function vaultBlobName(hash: unknown): string | undefined {
  if (typeof hash !== "string") return undefined;
  const trimmed = hash.trim().toLowerCase();
  const bare = trimmed.startsWith("sha256:")
    ? trimmed.slice("sha256:".length)
    : trimmed.startsWith("h")
      ? trimmed.slice(1)
      : trimmed;
  return SHA256_HEX.test(bare) ? "h" + bare : undefined;
}

function protectHash(protectedFiles: Set<string>, hash: unknown) {
  const blob = vaultBlobName(hash);
  if (blob) protectedFiles.add(blob);
}

// Never boot a runtime or hydrate a message bus to inspect storage. This
// maintenance operation holds the same exclusive writer lease as the daemon,
// reads the application database read-only and never traverses a workspace.
export function inspectVault(paths: DaemonRuntime["paths"], approval?: string) {
  // Fail-closed before acquiring WriterLease or scanning artifacts so an older
  // inspectVault never misreads a future schema and deletes live artifacts.
  preflightSchemaVersion(paths.db);
  const lease = new WriterLease(paths.db);
  try {
    const protectedFiles = new Set<string>();
    const db = new DatabaseSync(paths.db, { readOnly: true });
    try {
      assertSupportedSchemaVersion(db, paths.db);
      requireThat(db.prepare("PRAGMA quick_check").get()?.quick_check === "ok", "storage_unavailable");
      const artifacts = db.prepare("SELECT json FROM artifacts");
      for (const row of artifacts.iterate()) {
        const file = JSON.parse(String(row.json));
        if (typeof file.storageKey === "string") protectedFiles.add(basename(file.storageKey));
        protectHash(protectedFiles, file.hash);
      }
      // Keep historical and pending inputs too, even if an Artifact row is missing.
      const records = db.prepare("SELECT scope,json FROM module_records WHERE scope IN ('work','work.releases')");
      for (const row of records.iterate()) {
        const value = JSON.parse(String(row.json));
        if (row.scope === "work.releases") protectHash(protectedFiles, value.hash);
        else
          for (const a of (value as Work).attempts)
            for (const item of [...a.inputs, ...(a.items ?? []), ...(a.pendingResult?.items ?? [])])
              protectHash(protectedFiles, item.contentHash);
      }
    } finally {
      db.close();
    }
    const root = paths.artifacts;
    requireThat(realpathSync(root) === root && lstatSync(root).isDirectory(), "invalid_storage", 403);
    function candidate(name: string) {
      if (!/^h[a-f0-9]{64}$/.test(name) || protectedFiles.has(name)) return;
      const path = join(root, name);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.nlink !== 1) return;
      const bytes = readRegularFile(path);
      if ("h" + sha(bytes) !== name) return;
      return { name, bytes: bytes.length, inode: stat.ino, changed: stat.ctimeMs };
    }
    const candidates = readdirSync(root)
      .sort()
      .map(candidate)
      .filter((v) => v !== undefined);
    const preview = digest([root, candidates]);
    if (approval !== undefined) {
      requireThat(approval === preview, "storage_preview_changed");
      for (const file of candidates) {
        const targetPath = join(root, file.name);
        // W11-OBS-P3-02 + CHIEF-V14-MICRO-02 + W12-OBS-P3-01: Strict realpath + non-symlink lstatSync
        // AND candidate re-check inside try/catch immediately before unlink so concurrent ENOENT maps
        // fail-closed to `storage_preview_changed`.
        let realRoot: string | undefined;
        let rootStat: ReturnType<typeof lstatSync> | undefined;
        let entryStat: ReturnType<typeof lstatSync> | undefined;
        let currentCandidate: ReturnType<typeof candidate> | undefined;
        try {
          realRoot = realpathSync(root);
          rootStat = lstatSync(root);
          entryStat = lstatSync(targetPath);
          currentCandidate = candidate(file.name);
        } catch {
          // Handled fail-closed by requireThat below.
        }
        requireThat(
          Boolean(realRoot === root && rootStat && entryStat && currentCandidate) &&
            rootStat!.isDirectory() &&
            !rootStat!.isSymbolicLink() &&
            entryStat!.isFile() &&
            !entryStat!.isSymbolicLink() &&
            entryStat!.nlink === 1 &&
            entryStat!.ino === file.inode &&
            digest(currentCandidate ?? null) === digest(file),
          "storage_preview_changed",
        );
        unlinkSync(targetPath);
      }
    }
    return {
      preview,
      bytes: candidates.reduce((n, f) => n + f.bytes, 0),
      files: candidates.map((f) => f.name),
      reclaimed: approval !== undefined,
    };
  } finally {
    lease.close();
  }
}
