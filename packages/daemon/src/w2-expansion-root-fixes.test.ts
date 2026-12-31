/**
 * Wave 2 Open-Ended Expansion root-fix negative regression suite:
 * - P1 `a11y-check-WORKTREE-DIFF-BINARY-BREAKS-VIEWER`:
 *   1) `parsePatch` preview-only `allowBinarySummary` (default false, fail-closed when `verifyBinary` is set);
 *   2) `WorktreeRegistry` emits canonical Git `index` + `Binary files ... differ` for tracked and untracked
 *      binaries / empty files, parsing cleanly in preview mode while remaining rejected in publication mode;
 *   3) `publications.ts` still rejects unverified `Binary files ... differ` summaries with `patch_manifest_mismatch`;
 *   4) `apps/web/src/viewer/diff.ts` renders mixed binary+text diffs per-file without aborting the whole patch.
 * - P2 `a11y-check-TCP-DROP-FULLSCREEN-OVERLAY`:
 *   1) Real runtime execution of `apps/web/src/api.ts` (bundled via esbuild in memory): blocks offline mutations
 *      (`OfflineWriteError`, 0 fetch calls), permits auth-first reconnect endpoints (`/api/owner/status`,
 *      `/api/snapshot`, `/api/owner/connect`, `/api/owner/disconnect`), and surfaces `401`/`403` `ApiError`
 *      with revocation callback;
 *   2) `data.ts`, `actions.ts`, `chat.ts`, `render.ts`, `index.html` enforce the 4-condition positive predicate,
 *      transient `#reconnectBanner`, `clearAllTurnProgress()`, auth-first reconnect escalation to full `#offline`,
 *      and non-downgradable `owner_required` / `BroadcastChannel` revocation teardown.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build as esbuild } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import { matchesPatchManifest, parsePatch } from "@keelbay/core";
import { storeArtifact } from "./artifacts.js";
import { createRuntime, seedDemoRoom } from "./runtime.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

function runGit(cwd: string, args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CEILING_DIRECTORIES: tmpdir(),
    },
  });
}

async function loadWebApiModule(): Promise<{
  api: Record<string, (...args: any[]) => Promise<any>>;
  ApiError: new (message: string, status: number, revoked?: boolean) => Error & { status: number; revoked: boolean };
  OfflineWriteError: new (message: string) => Error;
  onAuthRevoked: (cb: (explicitRevoke: boolean) => void) => void;
  setOfflineWriteGuard: (isConnected: () => boolean, notice: () => string) => void;
}> {
  const built = await esbuild({
    entryPoints: [join(REPO_ROOT, "apps/web/src/api.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
    define: { "import.meta.env.VITE_KEELBAY_API": '""' },
  });
  const code = built.outputFiles[0]!.text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  return (await import(dataUrl)) as any;
}

describe("Wave 2 Root-Fix Closure (P1 Binary Diff Viewer + P2 Transient Reconnect Banner)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    while (cleanups.length) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it("P1 a11y-check-WORKTREE-DIFF-BINARY-BREAKS-VIEWER: Worktree mixed text + binary + untracked binary + empty diff parses in preview mode and fails closed in publication mode", async () => {
    const home = mkdtempSync(join(tmpdir(), "keelbay-w2-p1-home-"));
    const repo = mkdtempSync(join(tmpdir(), "keelbay-w2-p1-repo-"));
    vi.stubEnv("KEELBAY_HOME", home);
    vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
    cleanups.push(() => {
      rmSync(home, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    });

    // Seed a real git repository with tracked UTF-8 + tracked binaries (including `" and "` in filename).
    runGit(repo, ["init", "-q"]);
    runGit(repo, ["config", "user.email", "w2@keelbay.local"]);
    runGit(repo, ["config", "user.name", "W2 Tester"]);
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, "assets"), { recursive: true });
    mkdirSync(join(repo, "docs"), { recursive: true });
    writeFileSync(join(repo, "src/notes_中文_🔥.ts"), "export const title = '初始版本';\n", "utf8");
    writeFileSync(join(repo, "assets/logo.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
    writeFileSync(join(repo, "docs/a and b.bin"), Buffer.from([0x00, 0xde, 0xad, 0xbe, 0xef]));
    runGit(repo, ["add", "-A"]);
    runGit(repo, ["commit", "-q", "-m", "init"]);

    const rt = createRuntime({ native: () => [] });
    cleanups.push(() => {
      rt.modules.close();
      rt.store.close();
    });
    await seedDemoRoom(rt);

    const isolationRoot = mkdtempSync(join(tmpdir(), "keelbay-w2-p1-iso-"));
    cleanups.push(() => rmSync(isolationRoot, { recursive: true, force: true }));
    const wt = (await rt.modules.call("user", "keelbay_worktree_create", {
      repoRoot: repo,
      isolationRoot,
      slug: "w2-binary-diff-test",
    })) as { id: string; worktreePath: string };
    cleanups.push(async () => {
      try {
        await rt.modules.call("user", "keelbay_worktree_remove", { worktreeId: wt.id, confirmOwner: true });
      } catch {
        // ignore if already removed
      }
    });

    // Mutate tracked text, tracked binary, tracked binary with `" and "`, untracked binary, and untracked empty file.
    writeFileSync(
      join(wt.worktreePath, "src/notes_中文_🔥.ts"),
      "export const title = '初始版本';\nexport const status = '中文与🚀混合变更';\n",
      "utf8",
    );
    writeFileSync(
      join(wt.worktreePath, "assets/logo.bin"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0xfd, 0x99]),
    );
    writeFileSync(
      join(wt.worktreePath, "docs/a and b.bin"),
      Buffer.from([0x00, 0xca, 0xfe, 0xba, 0xbe, 0x42]),
    );
    writeFileSync(
      join(wt.worktreePath, "assets/probe.bin"),
      Buffer.from([0x00, 0x01, 0x02, 0x80, 0xff, 0x00, 0xaa]),
    );
    writeFileSync(join(wt.worktreePath, "empty.txt"), "");

    const report = (await rt.modules.call("user", "keelbay_worktree_diff", {
      worktreeId: wt.id,
      includePatch: true,
    })) as { diff: string };
    expect(report.diff).toContain("Binary files a/assets/logo.bin and b/assets/logo.bin differ");
    expect(report.diff).toContain("Binary files a/docs/a and b.bin and b/docs/a and b.bin differ");
    expect(report.diff).toContain("Binary files /dev/null and b/assets/probe.bin differ");
    expect(report.diff).toContain("index 0000000..e69de29");
    expect(report.diff).not.toContain("\uFFFD");

    // Preview-only mode parses EVERY file cleanly without breaking the whole viewer!
    const previewFiles = await parsePatch(report.diff, { rows: true, allowBinarySummary: true });
    expect(previewFiles).toBeDefined();
    expect(previewFiles!.length).toBe(5);
    const byTo = new Map(previewFiles!.map((f) => [f.to, f]));
    expect(byTo.get("src/notes_中文_🔥.ts")?.kind).toBe("text");
    expect(byTo.get("src/notes_中文_🔥.ts")?.added).toBe(1);
    expect(byTo.get("assets/logo.bin")?.kind).toBe("binary");
    expect(byTo.get("docs/a and b.bin")?.kind).toBe("binary");
    expect(byTo.get("assets/probe.bin")?.kind).toBe("binary");
    expect(byTo.get("empty.txt")?.kind).toBe("metadata");
    expect(
      matchesPatchManifest(
        previewFiles!,
        previewFiles!.map((f) => f.to),
      ),
    ).toBe(true);

    // Publication / default mode MUST remain fail-closed (`undefined`).
    expect(await parsePatch(report.diff)).toBeUndefined();
    expect(
      await parsePatch(report.diff, { allowBinarySummary: true, verifyBinary: async () => true }),
    ).toBeUndefined();

    // Real publication submission with a standard `Binary files ... differ` summary MUST fail closed (`patch_manifest_mismatch`).
    const started = (await rt.modules.call("user", "keelbay_work_start", {
      roomId: "room_dev",
      effect: "local",
      objective: "Verify binary summary cannot bypass publication verifier",
      assignee: "s_builder",
      requiredItems: [{ name: "patch", kind: "patch" }],
      idempotencyKey: "w2-p1-pub-fail-closed",
    })) as { workId: string; attemptId: string };
    const summaryOnlyPatch =
      "diff --git a/asset.bin b/asset.bin\n" +
      "new file mode 100644\n" +
      "index 0000000..c614cc9\n" +
      "Binary files /dev/null and b/asset.bin differ\n";
    const uploaded = storeArtifact(rt, {
      content: Buffer.from(summaryOnlyPatch, "utf8"),
      name: "summary.patch",
      mime: "text/x-diff",
      sender: rt.bus.sessions.get("s_builder")!,
      conversationId: "room_dev",
    });
    await expect(
      rt.modules.call("s_builder", "keelbay_work_submit", {
        workId: started.workId,
        attemptId: started.attemptId,
        idempotencyKey: "w2-p1-submit-summary",
        items: [
          {
            name: "patch",
            kind: "patch",
            text: "Summary binary patch",
            patch: { base: "7".repeat(40), repository: "demo", files: ["asset.bin"] },
            artifactId: uploaded.id,
          },
        ],
      }),
    ).rejects.toThrow("patch_manifest_mismatch");
  });

  it("P1 a11y-check-WORKTREE-DIFF-BINARY-BREAKS-VIEWER: web diff viewer enables allowBinarySummary, keeps manifest check, defaults to first text file, and renders per-file binary notice", () => {
    const diffSrc = readFileSync(join(REPO_ROOT, "apps/web/src/viewer/diff.ts"), "utf8");
    expect(diffSrc).toContain("parsePatch(text, { rows: true, allowBinarySummary: true })");
    expect(diffSrc).toContain("matchesPatchManifest(files, selection.manifest)");
    expect(diffSrc).not.toContain('files.some((f) => f.kind === "binary")');
    expect(diffSrc).toContain('if (f.kind === "binary")');
    expect(diffSrc).toContain('data-binary-file="true"');
    expect(diffSrc).toContain('files[0]?.kind === "binary"');
    expect(diffSrc).toContain('files.findIndex((f) => f.kind === "text")');
    expect(diffSrc).toContain('options.onViewSource\n      ? tr("Click View source to inspect the raw diff.")');
  });

  it("P2 a11y-check-TCP-DROP-FULLSCREEN-OVERLAY: runtime api.ts blocks offline writes (0 fetch calls), permits auth-first reconnect endpoints, and surfaces 401/403 ApiError", async () => {
    const { api, ApiError, OfflineWriteError, onAuthRevoked, setOfflineWriteGuard } = await loadWebApiModule();
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    let connected = false;
    setOfflineWriteGuard(
      () => connected,
      () => "离线重连中，暂未发送，草稿已保留",
    );

    // Offline mutations MUST reject with OfflineWriteError and issue ZERO network requests!
    await expect(api.send!("room_dev", { text: "hello" })).rejects.toThrow(OfflineWriteError);
    await expect(api.send!("room_dev", { text: "hello" })).rejects.toThrow("离线重连中，暂未发送，草稿已保留");
    await expect(api.tool!("work_accept", { workId: "w_1" })).rejects.toThrow(OfflineWriteError);
    await expect(api.removeWorktree!("wt_1", true)).rejects.toThrow(OfflineWriteError);
    await expect(api.createRoom!("New Room")).rejects.toThrow(OfflineWriteError);
    await expect(api.workAccess!({ roomId: "room_dev", mode: "auto_room" })).rejects.toThrow(OfflineWriteError);
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // Auth-first reconnect endpoints & explicit disconnect MUST still reach fetch when offline!
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/api/owner/status")) {
        return new Response(JSON.stringify({ connected: true }), { status: 200 });
      }
      if (url.endsWith("/api/owner/connect") || url.endsWith("/api/owner/disconnect")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/api/snapshot")) {
        return new Response(JSON.stringify({ cursor: { instance: "i1", revision: 1, event: 1 } }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    await expect(api.ownerStatus!()).resolves.toEqual({ connected: true });
    await expect(api.connect!("123456")).resolves.toEqual({ ok: true });
    await expect(api.disconnectOwner!()).resolves.toEqual({ ok: true });
    await expect(api.snapshot!()).resolves.toMatchObject({ cursor: { instance: "i1" } });
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // 401/403 responses MUST reject with typed ApiError and trigger onAuthRevoked on 401!
    connected = true;
    const revokedSpy = vi.fn();
    onAuthRevoked(revokedSpy);
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "owner_required", revoked: true }), { status: 401 }),
    );
    await expect(api.send!("room_dev", { text: "after-revoke" })).rejects.toMatchObject({
      name: "ApiError",
      message: "owner_required",
      status: 401,
      revoked: true,
    });
    expect(revokedSpy).toHaveBeenCalledWith(true);

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "owner_required" }), { status: 403 }),
    );
    try {
      await api.ownerStatus!();
      expect.unreachable("should have thrown ApiError");
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as { status: number }).status).toBe(403);
    }
  });

  it("P2 a11y-check-TCP-DROP-FULLSCREEN-OVERLAY: enforces 4-condition banner predicate, auth-first reconnect escalation, BroadcastChannel revocation, and draft-preserving write guards", () => {
    const dataSrc = readFileSync(join(REPO_ROOT, "apps/web/src/data.ts"), "utf8");
    const actionsSrc = readFileSync(join(REPO_ROOT, "apps/web/src/actions.ts"), "utf8");
    const indexHtml = readFileSync(join(REPO_ROOT, "apps/web/index.html"), "utf8");
    const cssSrc = readFileSync(join(REPO_ROOT, "apps/web/src/keelbay.css"), "utf8");

    // 1. Non-blocking reconnect banner element & styling present.
    expect(indexHtml).toContain('id="reconnectBanner"');
    expect(indexHtml).toContain('id="reconnectBannerRetry"');
    expect(cssSrc).toContain(".reconnect-banner");
    expect(cssSrc).toContain(".send-button.is-offline-guarded");

    // 2. Strict 4-condition positive predicate prevents cold-boot or owner_required downgrade.
    expect(dataSrc).toContain("function canShowReconnectBanner(detail: string, authError: boolean)");
    expect(dataSrc).toContain(
      '!authError &&\n    detail !== "owner_required" &&\n    ui.snapshot !== null &&\n    ui.model !== null &&\n    offlineReason !== "owner_required"',
    );

    // 3. Auth errors (401/403/owner_required) ALWAYS escalate to full setOffline("owner_required") which hides banner & wipes DOM.
    expect(dataSrc).toContain('error.status === 401 || error.status === 403 || error.message === "owner_required"');
    expect(dataSrc).toContain('if (authInfo.auth) {\n      setOffline("owner_required", { purgeStoredDrafts: authInfo.revoked });');
    expect(dataSrc).toContain(
      "function setOffline(detail: string, options?: { purgeStoredDrafts?: boolean }) {\n  hideReconnectBanner();",
    );
    expect(dataSrc).toContain('"reconnectBannerText"');

    // 4. Transient offline clears live turn progress, closes SSE, preserves drafts & #appShell.inert = false, and retries auth-first.
    expect(dataSrc).toContain("function setTransientOffline(detail: string)");
    const transientBlock = dataSrc.slice(
      dataSrc.indexOf("function setTransientOffline(detail: string)"),
      dataSrc.indexOf("function offlineCopy(detail: string)"),
    );
    expect(transientBlock).toContain("clearAllTurnProgress()");
    expect(transientBlock).toContain("cancelStreamActivity()");
    expect(dataSrc).toContain("ui.closeStream?.()");
    expect(transientBlock).toContain("showReconnectBanner()");
    expect(transientBlock).toContain("window.setTimeout(() => void refresh(), 2000)");
    expect(transientBlock).not.toContain('("appShell").inert = true');
    expect(transientBlock).not.toContain("clearAllComposerDrafts");
    expect(transientBlock).not.toContain("clearRightWorkbenchOnOffline");
    expect(transientBlock).not.toContain("clearDeliveryWorkbenchOnOffline");

    // 5. Reconnect always checks api.ownerStatus() BEFORE api.snapshot() and escalates if !st.connected.
    const statusIdx = dataSrc.indexOf("const st = await api.ownerStatus();");
    const snapIdx = dataSrc.indexOf("api.snapshot(prior, earlier");
    expect(statusIdx).toBeGreaterThan(0);
    expect(snapIdx).toBeGreaterThan(statusIdx);

    // 6. Send & act guard offline writes without touching drafts.
    expect(actionsSrc).toContain("if (!ui.connected) {\n    toast(offlineActionNotice());\n    return;\n  }");
    expect(dataSrc).toContain("if (!ui.connected) {\n    toast(offlineActionNotice());\n    return false;\n  }");
  });
});
