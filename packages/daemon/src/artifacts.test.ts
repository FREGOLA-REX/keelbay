import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cpSync, linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime, type DaemonRuntime } from "./runtime.js";
import { readArtifact, storeArtifact } from "./artifacts.js";
import { inspectVault } from "./vault.js";

let root: string;
let current: DaemonRuntime | undefined;

function stop() {
  current?.modules.close();
  current?.store.close();
  current = undefined;
}

function boot(name: string) {
  stop();
  vi.stubEnv("KEELBAY_HOME", join(root, name));
  current = createRuntime({ native: () => [], hydrate: true });
  return current;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "keelbay-vault-"));
});
afterEach(() => {
  stop();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const upload = (runtime: DaemonRuntime, value: string) =>
  storeArtifact(runtime, { content: Buffer.from(value), name: "记录.md", mime: "text/markdown" });

it("locates both versions in the restored vault while the original is gone", () => {
  const old = boot("original");
  const files = [upload(old, "first"), upload(old, "second")];
  old.persist();
  stop();
  cpSync(old.paths.home, join(root, "副本 1"), { recursive: true });
  rmSync(old.paths.home, { recursive: true });
  for (let i = 0; i < 2; i++) {
    const restored = boot("副本 1");
    for (const [index, original] of files.entries()) {
      const local = restored.bus.artifacts.get(original.id)!;
      expect(local).toEqual({ ...original, storageKey: join(restored.paths.artifacts, original.hash) });
      expect(readArtifact(restored, local).toString()).toBe(index ? "second" : "first");
    }
    restored.persist();
    stop();
    expect(inspectVault(restored.paths).files).toEqual([]);
  }
});

it.each([
  ["missing", /artifact_missing/], ["damaged", /artifact_changed/], ["link", /invalid_file/],
  ["alias", /ELOOP/], ["directory", /invalid_storage/],
] as const)("never consults a previous vault on %s", (kind, reason) => {
  const old = boot("original");
  const original = upload(old, "retained source");
  old.persist();
  stop();
  const home = join(root, "copy");
  cpSync(old.paths.home, home, { recursive: true });
  const vault = join(home, "artifacts");
  const path = join(vault, original.hash);
  unlinkSync(path);
  if (kind === "damaged") writeFileSync(path, "retained damage");
  if (kind === "link") linkSync(original.storageKey, path);
  if (kind === "alias") symlinkSync(original.storageKey, path);
  if (kind === "directory") {
    rmSync(vault, { recursive: true });
    symlinkSync(old.paths.artifacts, vault, "dir");
  }
  const restored = boot("copy");
  const local = restored.bus.artifacts.get(original.id)!;
  expect(() => readArtifact(restored, local)).toThrow(reason);
  expect(readFileSync(original.storageKey, "utf8")).toBe("retained source");
});

it("does not reinterpret unrelated paths, relative paths, traversal, or old short hashes", () => {
  const old = boot("original");
  const files = Array.from({ length: 4 }, (_, i) => upload(old, "same " + i));
  files[0]!.storageKey = join(root, "user", files[0]!.hash);
  files[1]!.storageKey = join("artifacts", files[1]!.hash);
  files[2]!.storageKey = old.paths.artifacts + "/../artifacts/" + files[2]!.hash;
  files[3]!.hash = files[3]!.hash.slice(0, 17);
  old.persist();
  stop();
  // Simulate legacy rows on disk without mutating the running catalog.
  const db = new DatabaseSync(old.paths.db);
  try {
    const update = db.prepare("UPDATE artifacts SET json=? WHERE id=?");
    for (const file of files) update.run(JSON.stringify(file), file.id);
  } finally {
    db.close();
  }
  cpSync(old.paths.home, join(root, "copy"), { recursive: true });
  const restored = boot("copy");
  for (const file of files) {
    const local = restored.bus.artifacts.get(file.id)!;
    expect(local.storageKey).toEqual(file.storageKey);
    expect(() => readArtifact(restored, local)).toThrow("invalid_storage");
  }
});

it("keeps failed registrations out of later commits and preserves shared bytes across a restart", () => {
  const rt = boot("atomic");
  const first = upload(rt, "shared");
  const before = rt.bus.artifactSnapshot().artifactCursor;
  const db = new DatabaseSync(rt.paths.db);
  try {
    db.exec(`CREATE TRIGGER fail_event BEFORE INSERT ON events WHEN json_extract(new.json,'$.eventType')='ArtifactCreated'
      BEGIN SELECT RAISE(ABORT,'event_fault'); END`);
    for (const value of ["shared", "unused"]) expect(() => upload(rt, value)).toThrow("artifact_registration_failed");
    db.exec("DROP TRIGGER fail_event");
    rt.persist();
    expect(rt.bus.artifacts.size).toBe(1);
    expect(rt.bus.artifactSnapshot(before.revision)).toMatchObject({ artifactCursor: before, artifacts: [] });
    expect(readArtifact(rt, first).toString()).toBe("shared");
  } finally {
    db.close();
  }
  stop();
  const inventory = inspectVault(rt.paths);
  expect(inventory.files).toHaveLength(1);
  expect(inventory.files).not.toContain(first.hash);
  const current = boot("atomic");
  expect([...current.bus.artifacts.values()]).toEqual([first]);
  expect(upload(current, "unused").version).toBe(2);
  stop();
  expect(inspectVault(rt.paths).files).toEqual([]);
});

it("keeps the draft receipt across restart and relocation without consulting the old file", () => {
  const rt = boot("first");
  const room = rt.bus.createRoom({ id: "source", title: "Source", createdBy: "user" });
  const draft = {
    name: "核算.md", mime: "text/markdown", content: Buffer.from("31.58"), conversationId: room.id,
    uploadKey: randomUUID(),
  };
  const file = storeArtifact(rt, draft);
  stop();
  const again = boot("first");
  expect(storeArtifact(again, draft)).toEqual(file);
  stop();
  cpSync(rt.paths.home, join(root, "second"), { recursive: true });
  rmSync(rt.paths.home, { recursive: true });
  const copy = boot("second");
  const found = storeArtifact(copy, draft);
  expect(found).toEqual({ ...file, storageKey: join(copy.paths.artifacts, file.hash) });
  expect(readArtifact(copy, found)).toEqual(draft.content);
  expect(copy.bus.events.filter(e => e.eventType === "ArtifactCreated")).toHaveLength(1);
  expect(storeArtifact(copy, { ...draft, uploadKey: undefined }).version).toBe(2);
});
