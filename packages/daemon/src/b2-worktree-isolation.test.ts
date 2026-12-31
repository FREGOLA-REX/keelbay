import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireGitRefLock, reserveWorkdir, tryAcquireGitRefLock } from "@keelbay/adapters";
import { credentialPath } from "@keelbay/mcp/local";
import { ownerKeyPath } from "./identity.js";
import { createRuntime, seedDemoRoom, type DaemonRuntime } from "./runtime.js";
import { startServer } from "./server.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Keelbay Test",
      GIT_AUTHOR_EMAIL: "test@keelbay.local",
      GIT_COMMITTER_NAME: "Keelbay Test",
      GIT_COMMITTER_EMAIL: "test@keelbay.local",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

function initTempRepo(root: string, name = "repo"): { repoRoot: string; baseCommit: string; commonGitDir: string } {
  const repoRoot = join(root, name);
  mkdirSync(repoRoot, { recursive: true });
  git(repoRoot, ["init", "-b", "main"]);
  writeFileSync(join(repoRoot, "README.md"), "# Temp Repo\nline 1\n", "utf8");
  writeFileSync(join(repoRoot, ".gitignore"), "ignored/\n*.tmp\n", "utf8");
  mkdirSync(join(repoRoot, "src"), { recursive: true });
  writeFileSync(join(repoRoot, "src", "app.ts"), "export const version = 1;\n", "utf8");
  writeFileSync(join(repoRoot, "src", "legacy.ts"), "export const legacy = true;\n", "utf8");
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", "initial commit"]);
  const baseCommit = git(repoRoot, ["rev-parse", "HEAD"]);
  const commonGitDir = realpathSync(join(repoRoot, ".git"));
  return { repoRoot: realpathSync(repoRoot), baseCommit, commonGitDir };
}

const FORBIDDEN_TEMPLATE_PATTERNS = [/\.wal$/i, /-wal$/i, /\.shm$/i, /-shm$/i, /\.sock$/i, /\.pid$/i, /\.lock$/i, /\.tmp$/i];

function cloneGitTemplateWhitelist(templateDir: string, destDir: string): { repoRoot: string; commonGitDir: string } {
  const templateInodes = new Set<number>();
  const clonedInodes = new Set<number>();
  const copyDir = (src: string, dst: string) => {
    mkdirSync(dst, { recursive: true });
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      if (FORBIDDEN_TEMPLATE_PATTERNS.some((re) => re.test(entry.name)) || entry.name === "worktrees") {
        throw new Error(`forbidden_template_artifact:${entry.name}`);
      }
      const sPath = join(src, entry.name);
      const dPath = join(dst, entry.name);
      const st = lstatSync(sPath);
      if (st.isSymbolicLink()) throw new Error(`forbidden_template_symlink:${entry.name}`);
      if (st.isDirectory()) {
        copyDir(sPath, dPath);
      } else if (st.isFile()) {
        templateInodes.add(st.ino);
        copyFileSync(sPath, dPath);
        const dstStat = lstatSync(dPath);
        if (templateInodes.has(dstStat.ino)) throw new Error(`inode_collision:${entry.name}`);
        clonedInodes.add(dstStat.ino);
      }
    }
  };
  copyDir(templateDir, destDir);
  for (const ino of clonedInodes) {
    if (templateInodes.has(ino)) throw new Error(`inode_overlap:${ino}`);
  }
  const repoRoot = realpathSync(destDir);
  return { repoRoot, commonGitDir: realpathSync(join(repoRoot, ".git")) };
}

describe("Worktrees: Git Worktree Isolation, gitRefLock, Live Diff & Protection", () => {
  let templateRoot: string;
  let templateRepo: { repoRoot: string; baseCommit: string; commonGitDir: string };
  let root: string;
  let home: string;
  let isolationRoot: string;
  let repoRoot: string;
  let baseCommit: string;
  let commonGitDir: string;
  let rt: DaemonRuntime;

  const call = async (tool: string, input: object = {}, actor = "user"): Promise<any> =>
    rt.modules.call(actor, `keelbay_${tool}`, input);

  beforeAll(() => {
    templateRoot = mkdtempSync(join(tmpdir(), "keelbay-b2-git-tpl-"));
    templateRepo = initTempRepo(templateRoot, "template");
  });

  afterAll(() => {
    rmSync(templateRoot, { recursive: true, force: true });
  });

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "keelbay-b2-worktree-"));
    home = join(root, "home");
    isolationRoot = join(root, "worktrees");
    mkdirSync(isolationRoot, { recursive: true });
    vi.stubEnv("KEELBAY_HOME", home);
    vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
    ({ repoRoot, commonGitDir } = cloneGitTemplateWhitelist(templateRepo.repoRoot, join(root, "repo")));
    baseCommit = templateRepo.baseCommit;
    rt = createRuntime({ native: () => [] });
    await seedDemoRoom(rt);
    rt.persist();
  });

  afterEach(() => {
    rt.modules.close();
    rt.store.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("serializes concurrent worktree creation via gitRefLock, isolates parallel workdir leases, and persists across restart", async () => {
    const [wtA, wtB] = await Promise.all([
      call("worktree_create", {
        repoRoot,
        isolationRoot,
        slug: "worker-a",
        boundSessionId: "s_builder",
      }),
      call("worktree_create", {
        repoRoot,
        isolationRoot,
        slug: "worker-b",
        boundSessionId: "s_reviewer",
      }),
    ]);

    expect(wtA.branch).toBe("keelbay/wt-worker-a");
    expect(wtB.branch).toBe("keelbay/wt-worker-b");
    expect(wtA.baseCommit).toBe(baseCommit);
    expect(wtB.baseCommit).toBe(baseCommit);
    expect(wtA.commonGitDir).toBe(commonGitDir);
    expect(wtB.commonGitDir).toBe(commonGitDir);
    expect(existsSync(wtA.worktreePath)).toBe(true);
    expect(existsSync(wtB.worktreePath)).toBe(true);

    // Parallel workdir leases on two distinct worktrees succeed simultaneously.
    const leaseA = reserveWorkdir(wtA.worktreePath);
    const leaseB = reserveWorkdir(wtB.worktreePath);
    expect(leaseA).toBeTruthy();
    expect(leaseB).toBeTruthy();
    // Same-worktree concurrent write is rejected with workdir_busy (undefined lease).
    expect(reserveWorkdir(wtA.worktreePath)).toBeUndefined();

    // Another unrelated repository's gitRefLock is never blocked by commonGitDir lock.
    const otherRepo = initTempRepo(root, "other-repo");
    const refLockA = await acquireGitRefLock(commonGitDir);
    const refLockOther = tryAcquireGitRefLock(otherRepo.commonGitDir);
    expect(refLockOther).toBeTruthy();
    expect(tryAcquireGitRefLock(commonGitDir)).toBeUndefined();

    const listedBusy = await call("worktree_list", {});
    expect(listedBusy.worktrees.find((w: any) => w.id === wtA.id).workdirBusy).toBe(true);
    expect(listedBusy.worktrees.find((w: any) => w.id === wtB.id).workdirBusy).toBe(true);

    leaseA!.close();
    leaseB!.close();
    refLockA.close();
    refLockOther!.close();

    // Persistence across daemon restart.
    rt.modules.close();
    rt.store.close();
    rt = createRuntime({ hydrate: true, native: () => [] });
    const reloaded = await call("worktree_list", {});
    expect(reloaded.worktrees).toHaveLength(2);
    expect(reloaded.worktrees.map((w: any) => w.branch).sort()).toEqual([
      "keelbay/wt-worker-a",
      "keelbay/wt-worker-b",
    ]);
  });

  it("blocks symlink escapes, outside-root paths, repoRoot registration, invalid branches, and non-owner access", async () => {
    const outsideDir = join(root, "outside-secret");
    mkdirSync(outsideDir, { recursive: true });
    const symlinkInside = join(isolationRoot, "escape-link");
    symlinkSync(outsideDir, symlinkInside);

    // Symlink inside isolationRoot escaping outside -> 403 symlink_escape.
    await expect(
      call("worktree_register", {
        repoRoot,
        isolationRoot,
        worktreePath: symlinkInside,
      }),
    ).rejects.toThrow("symlink_escape");

    // Pre-existing worktree created outside isolationRoot -> 403 worktree_outside_root.
    const outsideWt = join(root, "outside-wt");
    git(repoRoot, ["worktree", "add", "-b", "ext/wt", outsideWt, baseCommit]);
    await expect(
      call("worktree_register", {
        repoRoot,
        isolationRoot,
        worktreePath: outsideWt,
      }),
    ).rejects.toThrow("worktree_outside_root");

    // Symlink pointing to a valid external worktree still blocked as symlink_escape.
    const symlinkToWt = join(isolationRoot, "sneaky-wt");
    symlinkSync(outsideWt, symlinkToWt);
    await expect(
      call("worktree_register", {
        repoRoot,
        isolationRoot,
        worktreePath: symlinkToWt,
      }),
    ).rejects.toThrow("symlink_escape");

    // repoRoot itself cannot be registered even if isolationRoot is its parent.
    await expect(
      call("worktree_register", {
        repoRoot,
        isolationRoot: root,
        worktreePath: repoRoot,
      }),
    ).rejects.toThrow("worktree_cannot_be_repo_root");

    // Invalid branch names rejected.
    await expect(
      call("worktree_create", {
        repoRoot,
        isolationRoot,
        slug: "bad-branch",
        branch: "-evil",
      }),
    ).rejects.toThrow("invalid_branch_name");

    await expect(
      call("worktree_create", {
        repoRoot,
        isolationRoot,
        slug: "bad-dotdot",
        branch: "a..b",
      }),
    ).rejects.toThrow("invalid_branch_name");

    // Non-owner session cannot call owner-only worktree tools.
    await expect(call("worktree_list", {}, "s_builder")).rejects.toThrow();
    await expect(
      call("worktree_create", { repoRoot, isolationRoot, slug: "unauth" }, "s_builder"),
    ).rejects.toThrow();
  });

  it("contract-check: expands nested untracked directories with -uall, handles CJK/space/rename/delete/gitignore, and bounds >500 untracked files", async () => {
    const wt = await call("worktree_create", { repoRoot, isolationRoot, slug: "diff-case" });

    // Tracked edit, rename, delete, gitignored file, nested untracked dirs, and CJK + space paths.
    writeFileSync(join(wt.worktreePath, "src", "app.ts"), "export const version = 2;\nexport const extra = true;\n", "utf8");
    git(wt.worktreePath, ["mv", "src/legacy.ts", "src/renamed.ts"]);
    rmSync(join(wt.worktreePath, "README.md"));
    mkdirSync(join(wt.worktreePath, "ignored"), { recursive: true });
    writeFileSync(join(wt.worktreePath, "ignored", "cache.log"), "ignore me\n", "utf8");
    writeFileSync(join(wt.worktreePath, "scratch.tmp"), "ignore me too\n", "utf8");

    mkdirSync(join(wt.worktreePath, "reports", "sub"), { recursive: true });
    writeFileSync(join(wt.worktreePath, "reports", "one.md"), "# Report 1\n", "utf8");
    writeFileSync(join(wt.worktreePath, "reports", "sub", "two.md"), "# Report 2\n", "utf8");
    mkdirSync(join(wt.worktreePath, "中文 报告"), { recursive: true });
    writeFileSync(join(wt.worktreePath, "中文 报告", "草稿 1.md"), "测试中文路径\n", "utf8");

    const diff = await call("worktree_diff", { worktreeId: wt.id });
    expect(diff.dirty).toBe(true);
    expect(diff.aheadOfBase).toBe(false);
    expect(diff.diffSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(diff.diff).toContain("export const version = 2;");

    // Must expand nested untracked dirs into individual files (NEVER collapsed "reports/"), excluding .gitignore.
    expect(diff.untracked).toEqual([
      "reports/one.md",
      "reports/sub/two.md",
      "中文 报告/草稿 1.md",
    ]);
    expect(diff.untrackedTotal).toBe(3);
    expect(diff.untrackedTruncated).toBe(false);
    expect(diff.untrackedOmittedCount).toBe(0);
    expect(diff.files.some((f: any) => f.path === "src/app.ts")).toBe(true);
    expect(diff.files.some((f: any) => f.path === "README.md")).toBe(true);
    expect(diff.files.some((f: any) => f.path === "src/renamed.ts")).toBe(true);

    // ui-check / UX-B2-03: diff() is strictly read-only — persisted worktree status MUST remain "active" with zero SQLite writes!
    const listedAfterDiff = await call("worktree_list", {});
    const wtAfterDiff = listedAfterDiff.worktrees.find((w: any) => w.id === wt.id);
    expect(wtAfterDiff.status).toBe("active");
    expect(wtAfterDiff.updatedAt).toBeUndefined();

    // Bounded untracked expansion: >500 untracked files truncates cleanly with explicit metadata.
    const floodDir = join(wt.worktreePath, "reports", "flood");
    mkdirSync(floodDir, { recursive: true });
    for (let i = 0; i < 520; i++) {
      writeFileSync(join(floodDir, `f-${String(i).padStart(4, "0")}.txt`), `${i}\n`, "utf8");
    }
    const flooded = await call("worktree_diff", { worktreeId: wt.id });
    expect(flooded.untrackedTotal).toBe(523);
    expect(flooded.untracked).toHaveLength(500);
    expect(flooded.untrackedTruncated).toBe(true);
    expect(flooded.untrackedOmittedCount).toBe(23);
  });

  it("contract-check & dirty_worktree_protected: protects active dirLease, dirty files, unaccepted works, ahead commits, and removes cleanly after acceptance", async () => {
    const wt = await call("worktree_create", { repoRoot, isolationRoot, slug: "protect-case" });

    // 1. Active workdir lease blocks removal (contract-check) and leaves gitRefLock cleanly released.
    const activeLease = reserveWorkdir(wt.worktreePath);
    expect(activeLease).toBeTruthy();
    await expect(call("worktree_remove", { worktreeId: wt.id, confirmOwner: true })).rejects.toThrow("workdir_busy");
    expect(existsSync(wt.worktreePath)).toBe(true);
    // Confirm gitRefLock was released in finally block.
    const verifyRef = tryAcquireGitRefLock(commonGitDir);
    expect(verifyRef).toBeTruthy();
    verifyRef!.close();
    activeLease!.close();

    // 2. Untracked nested file triggers dirty_worktree_protected.
    mkdirSync(join(wt.worktreePath, "nested"), { recursive: true });
    writeFileSync(join(wt.worktreePath, "nested", "unsaved.txt"), "important\n", "utf8");
    await expect(call("worktree_remove", { worktreeId: wt.id, confirmOwner: true })).rejects.toThrow(
      "dirty_worktree_protected",
    );
    expect(existsSync(wt.worktreePath)).toBe(true);
    rmSync(join(wt.worktreePath, "nested"), { recursive: true, force: true });

    // 3. Committed ahead-of-base without accepted bound work -> dirty_worktree_protected.
    writeFileSync(join(wt.worktreePath, "src", "app.ts"), "export const version = 99;\n", "utf8");
    git(wt.worktreePath, ["add", "src/app.ts"]);
    git(wt.worktreePath, ["commit", "-m", "unaccepted work"]);
    await expect(call("worktree_remove", { worktreeId: wt.id, confirmOwner: true })).rejects.toThrow(
      "dirty_worktree_protected",
    );
    expect(existsSync(wt.worktreePath)).toBe(true);

    // 4. Bind to a real Work -> still protected while Work is unaccepted.
    const started = await call("work_start", {
      roomId: "room_dev",
      objective: "Ship isolated feature",
      assignee: "s_builder",
      effect: "local",
      requiredItems: ["summary"],
      idempotencyKey: "wt-work-1",
    });
    await call("worktree_bind", {
      worktreeId: wt.id,
      boundWorkId: started.workId,
      boundSessionId: "s_builder",
    });
    await expect(call("worktree_remove", { worktreeId: wt.id, confirmOwner: true })).rejects.toThrow(
      "dirty_worktree_protected",
    );

    // 5. Complete & accept the bound Work -> ahead-of-base clean worktree can now be safely removed.
    const builderView = await call("work_get", { workId: started.workId }, "s_builder");
    const attemptId = builderView.steps[0].current;
    await call(
      "work_submit",
      {
        workId: started.workId,
        attemptId,
        consumed: [],
        items: [{ name: "summary", text: "Feature ready on branch" }],
        idempotencyKey: "wt-sub-1",
      },
      "s_builder",
    );
    const ownerView = await call("work_get", { workId: started.workId });
    await call("work_open", {
      workId: started.workId,
      attemptId,
      deliveryId: ownerView.deliveryId,
      ref: ownerView.steps[0].attempt.items[0].ref,
      format: "text",
    });
    await call("work_accept", {
      workId: started.workId,
      expectedRevision: ownerView.revision,
      attemptIds: [attemptId],
      note: "Verified worktree commit",
      idempotencyKey: "wt-acc-1",
    });

    const removed = await call("worktree_remove", { worktreeId: wt.id, confirmOwner: true });
    expect(removed.status).toBe("archived");
    expect(existsSync(wt.worktreePath)).toBe(false);
    // Locks cleanly released after removal.
    const postRef = tryAcquireGitRefLock(commonGitDir);
    expect(postRef).toBeTruthy();
    postRef!.close();
  });

  it("B2-CX-01b: enforces mutual exclusion between bind and removeWorktree in both orders without blocking unrelated worktrees", async () => {
    const wtA = await call("worktree_create", { repoRoot, isolationRoot, slug: "race-a" });
    const wtB = await call("worktree_create", { repoRoot, isolationRoot, slug: "race-b" });
    const activeWork = await call("work_start", {
      roomId: "room_dev",
      objective: "Live unaccepted work for bind/remove race",
      assignee: "s_builder",
      effect: "local",
      requiredItems: ["out"],
      idempotencyKey: "race-work-1",
    });

    // Order 1: bind commits BEFORE remove -> remove MUST reject with dirty_worktree_protected and preserve directory on disk.
    await call("worktree_bind", { worktreeId: wtB.id, boundWorkId: activeWork.workId, boundSessionId: "s_builder" });
    await expect(call("worktree_remove", { worktreeId: wtB.id, confirmOwner: true })).rejects.toThrow(
      "dirty_worktree_protected",
    );
    expect(existsSync(wtB.worktreePath)).toBe(true);
    const bAfterReject = (await call("worktree_list", {})).worktrees.find((w: any) => w.id === wtB.id);
    expect(bAfterReject.status).toBe("active");
    expect(bAfterReject.boundWorkId).toBe(activeWork.workId);

    // Order 2: remove enters first (synchronous atomic status="removing" before async git worktree remove) ->
    // explicitly observe status="removing", verify late concurrent bind on wtA IMMEDIATELY rejects (`worktree_removing`),
    // while unrelated wtB can still be re-bound without blocking, and wtA ends cleanly archived with zero dangling binding!
    const removePromise = call("worktree_remove", { worktreeId: wtA.id, confirmOwner: true });
    const midList = (await call("worktree_list", {})).worktrees.find((w: any) => w.id === wtA.id);
    expect(["removing", "archived"]).toContain(midList.status);
    await expect(
      call("worktree_bind", { worktreeId: wtA.id, boundWorkId: activeWork.workId, boundSessionId: "s_builder" }),
    ).rejects.toThrow(/worktree_removing|worktree_archived/);
    // Unrelated worktree wtB is NOT blocked by wtA's removal.
    const reboundB = await call("worktree_bind", { worktreeId: wtB.id, boundSessionId: "s_reviewer" });
    expect(reboundB.boundSessionId).toBe("s_reviewer");

    const removedA = await removePromise;
    expect(removedA.status).toBe("archived");
    expect(removedA.boundWorkId).toBeUndefined();
    expect(existsSync(wtA.worktreePath)).toBe(false);
    expect(existsSync(wtB.worktreePath)).toBe(true);

    // Order 3: unordered simultaneous Promise.allSettled([remove, bind]) on wtC ->
    // NEVER allow both to succeed and NEVER leave an active bound work pointing to a deleted directory!
    const wtC = await call("worktree_create", { repoRoot, isolationRoot, slug: "race-c" });
    const [remRes, bindRes] = await Promise.allSettled([
      call("worktree_remove", { worktreeId: wtC.id, confirmOwner: true }),
      call("worktree_bind", { worktreeId: wtC.id, boundWorkId: activeWork.workId, boundSessionId: "s_builder" }),
    ]);
    expect(remRes.status === "fulfilled" && bindRes.status === "fulfilled").toBe(false);
    expect(remRes.status === "fulfilled" || bindRes.status === "fulfilled").toBe(true);
    const cFinal = (await call("worktree_list", {})).worktrees.find((w: any) => w.id === wtC.id);
    if (cFinal.status === "archived") {
      expect(cFinal.boundWorkId).toBeUndefined();
      expect(existsSync(wtC.worktreePath)).toBe(false);
    } else {
      expect(cFinal.boundWorkId).toBe(activeWork.workId);
      expect(existsSync(wtC.worktreePath)).toBe(true);
    }
  });

  it("B2-CX-01c: reconciles crash-interrupted removing records on restart/tick (pre-delete -> active, post-delete -> archived, unmounted -> paused)", async () => {
    const wtPre = await call("worktree_create", { repoRoot, isolationRoot, slug: "crash-pre" });
    const wtPost = await call("worktree_create", { repoRoot, isolationRoot, slug: "crash-post" });

    // Simulate abrupt process crash BEFORE deletion on wtPre (`status="removing"` persisted while directory & Git entry intact)
    // and AFTER physical deletion on wtPost (`status="removing"` persisted after `git worktree remove` finished).
    git(repoRoot, ["worktree", "remove", wtPost.worktreePath]);
    git(repoRoot, ["worktree", "prune"]);
    expect(existsSync(wtPre.worktreePath)).toBe(true);
    expect(existsSync(wtPost.worktreePath)).toBe(false);

    const records = rt.store.records<any>("work.worktrees");
    rt.store.command(rt.bus, (tx) => {
      const preRec = { ...records.get(wtPre.id), status: "removing" };
      const postRec = { ...records.get(wtPost.id), status: "removing" };
      rt.store.putRecord(tx, "work.worktrees", wtPre.id, preRec);
      rt.store.putRecord(tx, "work.worktrees", wtPost.id, postRec);
      records.set(wtPre.id, preRec);
      records.set(wtPost.id, postRec);
    });

    // Restart daemon (new process hydrates persisted `removing` records).
    rt.modules.close();
    rt.store.close();
    rt = createRuntime({ hydrate: true, native: () => [] });

    // Orphaned removing records MUST NOT claim `workdirBusy: true` in the fresh process!
    const preTick = (await call("worktree_list", {})).worktrees;
    expect(preTick.find((w: any) => w.id === wtPre.id).workdirBusy).toBe(false);
    expect(preTick.find((w: any) => w.id === wtPost.id).workdirBusy).toBe(false);

    // Run recovery tick (idempotent) -> wtPre safely restores to active, wtPost converges to archived!
    await rt.modules.tick();
    await rt.modules.tick();
    const afterTick = (await call("worktree_list", {})).worktrees;
    expect(afterTick.find((w: any) => w.id === wtPre.id).status).toBe("active");
    expect(existsSync(wtPre.worktreePath)).toBe(true);
    expect(afterTick.find((w: any) => w.id === wtPost.id).status).toBe("archived");
    expect(existsSync(wtPost.worktreePath)).toBe(false);

    // Pre-delete recovered worktree supports diff, bind, and normal clean removal; post-delete rejects late bind and is idempotent on remove!
    const preDiff = await call("worktree_diff", { worktreeId: wtPre.id });
    expect(preDiff.dirty).toBe(false);
    await expect(call("worktree_bind", { worktreeId: wtPost.id, boundSessionId: "s_builder" })).rejects.toThrow(
      "worktree_archived",
    );
    const postRemoveAgain = await call("worktree_remove", { worktreeId: wtPost.id, confirmOwner: true });
    expect(postRemoveAgain.status).toBe("archived");
    const preRemoved = await call("worktree_remove", { worktreeId: wtPre.id, confirmOwner: true });
    expect(preRemoved.status).toBe("archived");
    expect(existsSync(wtPre.worktreePath)).toBe(false);

    // Anomalous case: unmounted/missing repoRoot stays paused (`worktree_recovery_paused`) instead of blindly archiving!
    const wtAnom = await call("worktree_create", { repoRoot, isolationRoot, slug: "crash-anom" });
    const anomRecords = rt.store.records<any>("work.worktrees");
    rt.store.command(rt.bus, (tx) => {
      const broken = {
        ...anomRecords.get(wtAnom.id),
        status: "removing",
        repoRoot: join(root, "unmounted-volume"),
        commonGitDir: join(root, "unmounted-volume", ".git"),
      };
      rt.store.putRecord(tx, "work.worktrees", wtAnom.id, broken);
      anomRecords.set(wtAnom.id, broken);
    });
    await rt.modules.tick();
    expect((await call("worktree_list", {})).worktrees.find((w: any) => w.id === wtAnom.id).status).toBe("removing");
    await expect(call("worktree_bind", { worktreeId: wtAnom.id, boundSessionId: "s_builder" })).rejects.toThrow(
      "worktree_recovery_paused",
    );
  });

  it("exposes live HTTP endpoints GET/POST/DELETE /api/worktrees with owner-only auth and confirmation gate", async () => {
    const httpRoot = mkdtempSync(join(tmpdir(), "keelbay-b2-wt-http-"));
    const httpHome = join(httpRoot, "daemon");
    const httpIso = join(httpRoot, "iso");
    mkdirSync(httpIso, { recursive: true });
    const httpRepo = initTempRepo(httpRoot, "http-repo");
    vi.stubEnv("HOME", httpRoot);
    vi.stubEnv("KEELBAY_HOME", httpHome);
    const started = await startServer(0, { seedDemo: true, native: () => [] });
    const base = `http://127.0.0.1:${started.port}`;
    const ownerAuth = "Bearer " + readFileSync(ownerKeyPath(httpHome), "utf8").trim();
    const builderAuth = "Bearer " + readFileSync(credentialPath(httpHome, base, "s_builder")!, "utf8").trim();

    try {
      // Non-owner rejected.
      const unauth = await fetch(`${base}/api/worktrees`, {
        headers: { authorization: builderAuth },
      });
      expect(unauth.status).toBe(403);

      // Owner creates worktree over HTTP.
      const createRes = await fetch(`${base}/api/worktrees`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: ownerAuth },
        body: JSON.stringify({
          mode: "create",
          repoRoot: httpRepo.repoRoot,
          isolationRoot: httpIso,
          slug: "http-wt",
          boundSessionId: "s_builder",
        }),
      });
      const created = (await createRes.json()) as any;
      expect(createRes.status, JSON.stringify(created)).toBe(200);
      expect(created.branch).toBe("keelbay/wt-http-wt");

      // Edit file & query live diff over HTTP.
      writeFileSync(join(created.worktreePath, "src", "app.ts"), "export const version = 42;\n", "utf8");
      const diffRes = await fetch(`${base}/api/worktrees/${created.id}/diff`, {
        headers: { authorization: ownerAuth },
      });
      const diff = (await diffRes.json()) as any;
      expect(diffRes.status).toBe(200);
      expect(diff.dirty).toBe(true);
      expect(diff.diff).toContain("version = 42");

      // DELETE without confirmOwner -> 403.
      const noConfirm = await fetch(`${base}/api/worktrees/${created.id}`, {
        method: "DELETE",
        headers: { "content-type": "application/json", authorization: ownerAuth },
        body: JSON.stringify({}),
      });
      expect(noConfirm.status).toBe(403);

      // DELETE while dirty -> 409 dirty_worktree_protected.
      const dirtyDel = await fetch(`${base}/api/worktrees/${created.id}?confirmOwner=true`, {
        method: "DELETE",
        headers: { authorization: ownerAuth },
      });
      expect(dirtyDel.status).toBe(409);
      expect((await dirtyDel.json()) as any).toMatchObject({ error: "dirty_worktree_protected" });

      // Revert change cleanly and DELETE -> 200 archived.
      writeFileSync(join(created.worktreePath, "src", "app.ts"), "export const version = 1;\n", "utf8");
      const cleanDel = await fetch(`${base}/api/worktrees/${created.id}`, {
        method: "DELETE",
        headers: { "content-type": "application/json", authorization: ownerAuth },
        body: JSON.stringify({ confirmOwner: true }),
      });
      expect(cleanDel.status).toBe(200);
      expect(((await cleanDel.json()) as any).status).toBe("archived");
      expect(existsSync(created.worktreePath)).toBe(false);
    } finally {
      started.server.closeAllConnections();
      started.server.close();
      await once(started.server, "close");
      rmSync(httpRoot, { recursive: true, force: true });
    }
  });

  it("contract-check / ARCH-B2-01 / ui-check: never runs repo-wide git worktree prune (preserves offline bystander worktrees) and pauses instead of archiving when target path is offline", async () => {
    // 1. Create an unmanaged bystander Git worktree and take it temporarily offline (simulate unmounted volume).
    const bystanderPath = join(root, "bystander-wt");
    const bystanderOffline = join(root, "bystander-wt-offline");
    git(repoRoot, ["worktree", "add", "-b", "ext/bystander", bystanderPath, baseCommit]);
    const canonicalBystander = realpathSync(bystanderPath);
    renameSync(canonicalBystander, bystanderOffline);

    // 2. Create and cleanly remove a Keelbay managed worktree in the SAME repository.
    const targetWt = await call("worktree_create", { repoRoot, isolationRoot, slug: "managed-target" });
    const removed = await call("worktree_remove", { worktreeId: targetWt.id, confirmOwner: true });
    expect(removed.status).toBe("archived");
    expect(existsSync(targetWt.worktreePath)).toBe(false);

    // 3. Bystander worktree MUST STILL be registered in Git (zero repo-wide `git worktree prune` damage!).
    const wtListAfter = git(repoRoot, ["worktree", "list", "--porcelain"]);
    expect(wtListAfter).toContain(canonicalBystander);
    expect(wtListAfter).not.toContain(targetWt.worktreePath);

    // Restore bystander volume and confirm native Git works cleanly!
    renameSync(bystanderOffline, canonicalBystander);
    expect(git(canonicalBystander, ["status", "--short"])).toBe("");
    expect(git(canonicalBystander, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("ext/bystander");

    // 4. Missing target directory STILL registered in Git -> removeWorktree pauses with 409 worktree_recovery_paused (NEVER silently archived!).
    const offlineTarget = await call("worktree_create", { repoRoot, isolationRoot, slug: "offline-target" });
    const offlineBak = join(root, "offline-target-bak");
    renameSync(offlineTarget.worktreePath, offlineBak);
    await expect(
      call("worktree_remove", { worktreeId: offlineTarget.id, confirmOwner: true }),
    ).rejects.toThrow("worktree_recovery_paused");
    expect((await call("worktree_list", {})).worktrees.find((w: any) => w.id === offlineTarget.id).status).toBe("active");

    // 5. Persisted `status="removing"` when directory is missing AND Git still lists it (prunable) ->
    // reconcileStaleRemovals() / tick() MUST stay paused (`removing`) instead of pruning or archiving!
    const records = rt.store.records<any>("work.worktrees");
    rt.store.command(rt.bus, (tx) => {
      const rec = { ...records.get(offlineTarget.id), status: "removing" };
      rt.store.putRecord(tx, "work.worktrees", offlineTarget.id, rec);
      records.set(offlineTarget.id, rec);
    });
    await rt.modules.tick();
    expect((await call("worktree_list", {})).worktrees.find((w: any) => w.id === offlineTarget.id).status).toBe("removing");
    // diff() on a `removing` record MUST reject read-only with 409 worktree_removing without mutating SQLite!
    await expect(call("worktree_diff", { worktreeId: offlineTarget.id })).rejects.toThrow("worktree_removing");
    expect((await call("worktree_list", {})).worktrees.find((w: any) => w.id === offlineTarget.id).status).toBe("removing");
    // Git registration for offlineTarget is STILL intact; bringing it back recovers to `active` cleanly!
    renameSync(offlineBak, offlineTarget.worktreePath);
    await rt.modules.tick();
    expect((await call("worktree_list", {})).worktrees.find((w: any) => w.id === offlineTarget.id).status).toBe("active");
  });

  it("ui-check / UX-B2-02 / ui-check / ui-check: NUL-safe CJK/rename numstat, UTF-8-safe 2MiB truncation (0 U+FFFD), >16MiB streaming diff, read-only diff, baseCommit & bind symlink checks", async () => {
    // 1. CJK tracked files + CJK rename in base commit -> exact non-null additions/deletions, zero phantom duplicates!
    mkdirSync(join(repoRoot, "中文目录"), { recursive: true });
    writeFileSync(join(repoRoot, "中文目录", "报告.txt"), "第一行\n第二行\n", "utf8");
    writeFileSync(join(repoRoot, "中文目录", "旧稿.txt"), "旧内容一行\n旧内容二行\n", "utf8");
    git(repoRoot, ["add", "."]);
    git(repoRoot, ["commit", "-m", "add cjk files"]);
    const cjkBase = git(repoRoot, ["rev-parse", "HEAD"]);

    const wt = await call("worktree_create", { repoRoot, isolationRoot, slug: "cjk-stream", baseCommit: cjkBase });
    writeFileSync(join(wt.worktreePath, "中文目录", "报告.txt"), "第一行\n第二行修改\n第三行新增\n", "utf8");
    git(wt.worktreePath, ["mv", "中文目录/旧稿.txt", "中文目录/新稿.txt"]);
    writeFileSync(join(wt.worktreePath, "中文目录", "新稿.txt"), "旧内容一行\n旧内容二行\n新增一行\n", "utf8");

    const cjkDiff = await call("worktree_diff", { worktreeId: wt.id });
    const reportEntry = cjkDiff.files.find((f: any) => f.path === "中文目录/报告.txt");
    const renamedEntry = cjkDiff.files.find((f: any) => f.path === "中文目录/新稿.txt");
    expect(reportEntry).toEqual({ path: "中文目录/报告.txt", status: "M", additions: 2, deletions: 1 });
    expect(renamedEntry).toMatchObject({ path: "中文目录/新稿.txt", additions: 1, deletions: 0 });
    // Zero octal-escaped or `old => new` phantom duplicate entries!
    expect(cjkDiff.files.some((f: any) => f.path.includes("=>") || f.path.includes("\\344"))).toBe(false);
    // Persisted record remains strictly unchanged (`active`, no `updatedAt`) after read-only diff!
    const afterCjkDiff = (await call("worktree_list", {})).worktrees.find((w: any) => w.id === wt.id);
    expect(afterCjkDiff.status).toBe("active");
    expect(afterCjkDiff.updatedAt).toBeUndefined();

    // 2. ~2.1 MiB Chinese diff -> truncates at exact UTF-8 codepoint boundary with ZERO U+FFFD!
    const chineseChunk = "中文性能测试内容行，验证截断不会产生断字节乱码！\n"; // 70 bytes UTF-8
    writeFileSync(join(wt.worktreePath, "中文目录", "报告.txt"), chineseChunk.repeat(32_000), "utf8");
    const zhLargeDiff = await call("worktree_diff", { worktreeId: wt.id });
    expect(zhLargeDiff.truncated).toBe(true);
    expect(zhLargeDiff.diffBytes).toBeGreaterThan(2 * 1024 * 1024);
    expect(Buffer.byteLength(zhLargeDiff.diff, "utf8")).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(zhLargeDiff.diff.includes("\uFFFD")).toBe(false);
    const exactGitDiffBuf = execFileSync("git", ["diff", cjkBase, "--"], {
      cwd: wt.worktreePath,
      maxBuffer: 16 * 1024 * 1024,
    });
    expect(zhLargeDiff.diffBytes).toBe(exactGitDiffBuf.byteLength);
    expect(zhLargeDiff.diffSha256).toBe(createHash("sha256").update(exactGitDiffBuf).digest("hex"));

    // 3. >16.5 MiB diff -> streams without hitting 16 MiB maxBuffer failure!
    const hugeLine = "X".repeat(1023) + "\n"; // 1024 bytes
    writeFileSync(join(wt.worktreePath, "src", "app.ts"), hugeLine.repeat(17_000), "utf8");
    const hugeDiff = await call("worktree_diff", { worktreeId: wt.id });
    expect(hugeDiff.truncated).toBe(true);
    expect(hugeDiff.diffBytes).toBeGreaterThan(16 * 1024 * 1024);
    expect(Buffer.byteLength(hugeDiff.diff, "utf8")).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(hugeDiff.diffSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(hugeDiff.diff.includes("\uFFFD")).toBe(false);

    // 4. ui-check: registerWorktree rejects non-existent 40-hex baseCommit with 422 invalid_base_commit.
    const preExisting = join(isolationRoot, "pre-existing-wt");
    git(repoRoot, ["worktree", "add", "-b", "ext/pre-reg", preExisting, cjkBase]);
    await expect(
      call("worktree_register", {
        repoRoot,
        isolationRoot,
        worktreePath: preExisting,
        baseCommit: "a".repeat(40),
      }),
    ).rejects.toThrow("invalid_base_commit");

    // 5. ui-check: bind() rejects symlink swap with 403 symlink_escape.
    const registered = await call("worktree_register", {
      repoRoot,
      isolationRoot,
      worktreePath: preExisting,
      baseCommit: cjkBase,
    });
    const decoyDir = join(root, "decoy-target");
    mkdirSync(decoyDir, { recursive: true });
    const movedOriginal = join(root, "pre-existing-moved");
    renameSync(registered.worktreePath, movedOriginal);
    symlinkSync(decoyDir, registered.worktreePath);
    await expect(
      call("worktree_bind", { worktreeId: registered.id, boundSessionId: "s_builder" }),
    ).rejects.toThrow("symlink_escape");
  });

  it("contract-check: createWorktree registration-failure rollback verifies ownership/HEAD and uses atomic update-ref -d across all 5 scenarios", async () => {
    const branchExists = (branchName: string): string | undefined => {
      try {
        return git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branchName}`]);
      } catch {
        return undefined;
      }
    };

    // Unrelated bystander branch that must NEVER be harmed across any rollback scenario.
    git(repoRoot, ["branch", "unrelated/keep-me", baseCommit]);

    const runWithFailingRegistration = async (
      slug: string,
      branch: string,
      duringFailure?: (wtPath: string) => void | (() => void),
    ): Promise<Error> => {
      const targetPath = join(isolationRoot, slug);
      const origPutRecord = rt.store.putRecord.bind(rt.store);
      const cleanups: Array<() => void> = [];
      const spy = vi.spyOn(rt.store, "putRecord").mockImplementation((tx, scope, id, value) => {
        if (scope === "work.worktrees") {
          const hook = duringFailure?.(realpathSync(targetPath));
          if (typeof hook === "function") cleanups.push(hook);
          throw new Error(`simulated_store_failure_${slug}`);
        }
        return origPutRecord(tx, scope, id, value);
      });
      try {
        await call("worktree_create", { repoRoot, isolationRoot, slug, branch });
        throw new Error("expected createWorktree to reject");
      } catch (err) {
        return err as Error;
      } finally {
        spy.mockRestore();
        for (const fn of cleanups) fn();
      }
    };

    // Scenario 1: Pure registration failure with ZERO external writes -> cleans up worktree AND atomically deletes branch!
    const err1 = await runWithFailingRegistration("rb-clean", "keelbay/wt-rb-clean");
    expect(err1.message).toBe("simulated_store_failure_rb-clean");
    expect(existsSync(join(isolationRoot, "rb-clean"))).toBe(false);
    expect(branchExists("keelbay/wt-rb-clean")).toBeUndefined();

    // Scenario 2: Untracked / uncommitted edit before registration fails -> preserves path & branch with recovery entry!
    const err2 = await runWithFailingRegistration("rb-dirty", "keelbay/wt-rb-dirty", (wtPath) => {
      writeFileSync(join(wtPath, "unsaved-external.txt"), "external tool edit\n", "utf8");
    });
    expect(err2.message).toContain("simulated_store_failure_rb-dirty");
    expect(err2.message).toContain("worktree_preserved:worktree_dirty");
    expect(err2.message).toContain("keelbay_worktree_register");
    expect(existsSync(join(isolationRoot, "rb-dirty", "unsaved-external.txt"))).toBe(true);
    expect(branchExists("keelbay/wt-rb-dirty")).toBe(baseCommit);
    // Owner can explicitly adopt the preserved worktree via the recovery entry!
    const recoveredDirty = await call("worktree_register", {
      repoRoot,
      isolationRoot,
      worktreePath: join(isolationRoot, "rb-dirty"),
      baseCommit,
    });
    expect(recoveredDirty.status).toBe("dirty");

    // Scenario 3 (exact Codex contract-check repro): External tool commits a NEW commit before registration fails!
    // Working tree is clean in Git, but HEAD advanced -> MUST preserve BOTH worktree path AND branch pointing to new commit!
    let externalCommitSha = "";
    const err3 = await runWithFailingRegistration("rb-committed", "keelbay/wt-rb-committed", (wtPath) => {
      writeFileSync(join(wtPath, "src", "app.ts"), "export const version = 777;\n", "utf8");
      git(wtPath, ["add", "src/app.ts"]);
      git(wtPath, ["commit", "-m", "external unaccepted commit"]);
      externalCommitSha = git(wtPath, ["rev-parse", "HEAD"]);
    });
    expect(externalCommitSha).not.toBe(baseCommit);
    expect(err3.message).toContain("simulated_store_failure_rb-committed");
    expect(err3.message).toContain("worktree_preserved:branch_advanced");
    expect(err3.message).toContain("keelbay_worktree_register");
    expect(existsSync(join(isolationRoot, "rb-committed"))).toBe(true);
    expect(branchExists("keelbay/wt-rb-committed")).toBe(externalCommitSha);
    expect(git(join(isolationRoot, "rb-committed"), ["rev-parse", "HEAD"])).toBe(externalCommitSha);

    // Scenario 4: Directory/branch switched or replaced before registration fails -> preserves path & branch!
    const err4 = await runWithFailingRegistration("rb-switched", "keelbay/wt-rb-switched", (wtPath) => {
      git(wtPath, ["checkout", "--detach", baseCommit]);
    });
    expect(err4.message).toContain("simulated_store_failure_rb-switched");
    expect(err4.message).toContain("worktree_preserved:branch_changed");
    expect(existsSync(join(isolationRoot, "rb-switched"))).toBe(true);
    expect(branchExists("keelbay/wt-rb-switched")).toBe(baseCommit);

    // Scenario 5: Rollback blocked/fails (e.g. active live executor holds reserveWorkdir lease on created path) ->
    // NEVER swallows original store error, preserves path & branch, and never harms unrelated branches!
    const err5 = await runWithFailingRegistration("rb-busy", "keelbay/wt-rb-busy", (wtPath) => {
      const liveLease = reserveWorkdir(wtPath);
      expect(liveLease).toBeTruthy();
      return () => liveLease?.close();
    });
    expect(err5.message).toContain("simulated_store_failure_rb-busy");
    expect(err5.message).toContain("worktree_preserved:workdir_busy");
    expect(existsSync(join(isolationRoot, "rb-busy"))).toBe(true);
    expect(branchExists("keelbay/wt-rb-busy")).toBe(baseCommit);

    // Unrelated branch remains 100% untouched throughout all 5 scenarios!
    expect(branchExists("unrelated/keep-me")).toBe(baseCommit);
  });

  it("contract-check (pg-wt-current-0907 & pg-wt-race-0909): protects bound worktrees when acceptance is suspended/superseded, including restart, at-base, and interleaved revocation during removing", async () => {
    const setupAcceptedBoundWork = async (opts: {
      slug: string;
      aheadOfBase?: boolean;
      accept?: boolean;
      dirtyFile?: boolean;
    }) => {
      // Create a private source room message + explicit grant to s_builder, then bind it to work.
      const srcRoom = rt.bus.createRoom({
        id: `room_src_${opts.slug.replace(/[^a-zA-Z0-9_]/g, "_")}`,
        title: `Source ${opts.slug}`,
        createdBy: "user",
        wakeMode: "manual",
      });
      await rt.bus.send({
        conversationId: srcRoom.id,
        senderId: "user",
        target: { kind: "room", id: srcRoom.id },
        text: `Secret contract fact for ${opts.slug}: fee=25`,
        idempotencyKey: `src_msg_${opts.slug}`,
        source: "user",
      });
      const found = await call("search", { source: srcRoom.id, query: `fact for ${opts.slug}` });
      expect(found.matches.length).toBeGreaterThan(0);
      const sel = {
        source: srcRoom.id,
        recipient: "s_builder",
        refs: [found.matches[0].ref],
        objective: `Work source ${opts.slug}`,
        allowLearning: false,
      };
      const { preview } = await call("context_preview", sel);
      const grant = await call("context_grant", {
        selection: sel,
        preview,
        idempotencyKey: `grant_${opts.slug}`,
      });

      const started = await call("work_start", {
        roomId: "room_dev",
        objective: `Deliver ${opts.slug}`,
        assignee: "s_builder",
        effect: "local",
        requiredItems: ["summary"],
        idempotencyKey: `start_${opts.slug}`,
      });
      const workId: string = started.workId;
      const attemptId: string = started.attemptId;

      // Builder searches and reads the granted source during work execution -> links provenance dependency!
      const [bMatch] = (await call("search", { query: "", handoffId: grant.id }, "s_builder")).matches;
      expect(bMatch).toBeTruthy();
      await call("read", { ref: bMatch.ref }, "s_builder");

      await call(
        "work_submit",
        {
          workId,
          attemptId,
          idempotencyKey: `submit_${opts.slug}`,
          items: [{ name: "summary", text: `Verified ${opts.slug} fee=25` }],
        },
        "s_builder",
      );

      if (opts.accept !== false) {
        const wBefore = await call("work_get", { workId });
        await call("work_open", {
          workId,
          attemptId,
          deliveryId: wBefore.deliveryId,
          ref: wBefore.steps[0].attempt.items[0].ref,
          format: "text",
        });
        await call("work_accept", {
          workId,
          expectedRevision: wBefore.revision,
          attemptIds: [attemptId],
          note: `Accepted ${opts.slug}`,
          idempotencyKey: `accept_${opts.slug}`,
        });
      }

      const wt = await call("worktree_create", {
        repoRoot,
        isolationRoot,
        slug: opts.slug,
        boundSessionId: "s_builder",
        boundWorkId: workId,
      });

      if (opts.aheadOfBase) {
        writeFileSync(join(wt.worktreePath, "src", "app.ts"), `export const version = "${opts.slug}";\n`, "utf8");
        git(wt.worktreePath, ["add", "src/app.ts"]);
        git(wt.worktreePath, ["commit", "-m", `commit ${opts.slug}`]);
      }
      if (opts.dirtyFile) {
        writeFileSync(join(wt.worktreePath, "uncommitted.txt"), "dirty\n", "utf8");
      }
      return { workId, grantId: grant.id as string, wt, srcRoomId: srcRoom.id };
    };

    // ── Codex 6-case matrix ──
    // Case 1: Revoked (suspended), clean, ahead-of-base -> REJECTS dirty_worktree_protected, keeps directory!
    const c1 = await setupAcceptedBoundWork({ slug: "cx13-revoked-ahead", aheadOfBase: true });
    await call("context_revoke", { grantId: c1.grantId });
    const proj1 = await call("audit_projection", { workId: c1.workId });
    expect(proj1.accepted).toBe(false);
    expect(proj1.acceptanceStatus).toBe("suspended");
    await expect(call("worktree_remove", { worktreeId: c1.wt.id, confirmOwner: true })).rejects.toThrow(
      /dirty_worktree_protected/,
    );
    expect(existsSync(c1.wt.worktreePath)).toBe(true);
    expect((await call("worktree_list", {})).worktrees.find((w: any) => w.id === c1.wt.id).status).toBe("active");

    // Case 2: Same after daemon restart -> STILL rejects dirty_worktree_protected, keeps directory!
    rt.persist();
    rt.modules.close();
    rt.store.close();
    rt = createRuntime({ hydrate: true, native: () => [] });
    await expect(call("worktree_remove", { worktreeId: c1.wt.id, confirmOwner: true })).rejects.toThrow(
      /dirty_worktree_protected/,
    );
    expect(existsSync(c1.wt.worktreePath)).toBe(true);

    // Case 3: Revoked (suspended), clean, AT baseCommit (NOT ahead of base) -> REJECTS dirty_worktree_protected!
    const c3 = await setupAcceptedBoundWork({ slug: "cx13-revoked-atbase", aheadOfBase: false });
    await call("context_revoke", { grantId: c3.grantId });
    await expect(call("worktree_remove", { worktreeId: c3.wt.id, confirmOwner: true })).rejects.toThrow(
      /dirty_worktree_protected/,
    );
    expect(existsSync(c3.wt.worktreePath)).toBe(true);

    // Case 4: Current effective acceptance, clean, ahead-of-base -> ALLOWS confirmOwner=true & archives!
    const c4 = await setupAcceptedBoundWork({ slug: "cx13-active-ahead", aheadOfBase: true });
    const removed4 = await call("worktree_remove", { worktreeId: c4.wt.id, confirmOwner: true });
    expect(removed4.status).toBe("archived");
    expect(existsSync(c4.wt.worktreePath)).toBe(false);

    // Case 5: Never accepted -> REJECTS dirty_worktree_protected!
    const c5 = await setupAcceptedBoundWork({ slug: "cx13-never-accepted", aheadOfBase: false, accept: false });
    await expect(call("worktree_remove", { worktreeId: c5.wt.id, confirmOwner: true })).rejects.toThrow(
      /dirty_worktree_protected/,
    );
    expect(existsSync(c5.wt.worktreePath)).toBe(true);

    // Case 6: Revoked + uncommitted dirty file -> REJECTS dirty_worktree_protected!
    const c6 = await setupAcceptedBoundWork({ slug: "cx13-revoked-dirty", aheadOfBase: false, dirtyFile: true });
    await call("context_revoke", { grantId: c6.grantId });
    await expect(call("worktree_remove", { worktreeId: c6.wt.id, confirmOwner: true })).rejects.toThrow(
      /dirty_worktree_protected/,
    );
    expect(existsSync(c6.wt.worktreePath)).toBe(true);

    // ── Interleaved revocation during `removing` (`pg-wt-race-0909`) — BOTH ahead-of-base & at-base ──
    for (const ahead of [true, false]) {
      const slug = ahead ? "cx13-race-ahead" : "cx13-race-atbase";
      const race = await setupAcceptedBoundWork({ slug, aheadOfBase: ahead });
      const origPutRecord = rt.store.putRecord.bind(rt.store);
      let triggered = false;
      const spy = vi.spyOn(rt.store, "putRecord").mockImplementation((tx, scope, id, value: any) => {
        const res = origPutRecord(tx, scope, id, value);
        if (!triggered && scope === "work.worktrees" && id === race.wt.id && value?.status === "removing") {
          triggered = true;
          // Schedule revocation on next tick while removeWorktree is awaiting async git status / rev-parse!
          queueMicrotask(() => {
            void call("context_revoke", { grantId: race.grantId });
          });
        }
        return res;
      });
      try {
        await expect(call("worktree_remove", { worktreeId: race.wt.id, confirmOwner: true })).rejects.toThrow(
          /dirty_worktree_protected/,
        );
      } finally {
        spy.mockRestore();
      }
      expect(triggered).toBe(true);
      expect(existsSync(race.wt.worktreePath)).toBe(true);
      expect((await call("worktree_list", {})).worktrees.find((w: any) => w.id === race.wt.id).status).toBe("active");
    }

    // ── Suspend & restore authorization -> blocked while suspended, allowed again once restored! ──
    const revCase = await setupAcceptedBoundWork({ slug: "cx13-restore", aheadOfBase: true });
    await rt.bus.setCommunicationEnabled("s_builder", false);
    rt.persist();
    expect((await call("audit_projection", { workId: revCase.workId })).acceptanceStatus).toBe("suspended");
    await expect(call("worktree_remove", { worktreeId: revCase.wt.id, confirmOwner: true })).rejects.toThrow(
      /dirty_worktree_protected/,
    );
    expect(existsSync(revCase.wt.worktreePath)).toBe(true);

    await rt.bus.setCommunicationEnabled("s_builder", true);
    rt.persist();
    expect((await call("audit_projection", { workId: revCase.workId })).accepted).toBe(true);
    const removedAfterRestore = await call("worktree_remove", { worktreeId: revCase.wt.id, confirmOwner: true });
    expect(removedAfterRestore.status).toBe("archived");
    expect(existsSync(revCase.wt.worktreePath)).toBe(false);

    // ── Revision supersedes prior acceptance -> blocks removal even when clean & at-base! ──
    const supCase = await setupAcceptedBoundWork({ slug: "cx13-superseded", aheadOfBase: false });
    await call("context_revoke", { grantId: supCase.grantId });
    const wCur = await call("work_get", { workId: supCase.workId });
    const stepId = wCur.steps[0].id as string;
    await call("work_revise", {
      workId: supCase.workId,
      expectedRevision: wCur.revision,
      objective: "Revised objective invalidating prior acceptance",
      step: {
        id: stepId,
        title: "Revised step",
        assignee: "s_builder",
        effect: "local",
        produces: ["summary"],
      },
      idempotencyKey: "revise_cx13_superseded",
    });
    expect((await call("audit_projection", { workId: supCase.workId })).accepted).toBe(false);
    await expect(call("worktree_remove", { worktreeId: supCase.wt.id, confirmOwner: true })).rejects.toThrow(
      /dirty_worktree_protected/,
    );
    expect(existsSync(supCase.wt.worktreePath)).toBe(true);
  });
});
