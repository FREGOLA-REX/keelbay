import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { isMemorySqlitePath, WriterLease } from "@keelbay/core/node";
import type { Context } from "./modules/context.js";
import { semanticPlugin } from "./modules/semantic.js";
import type { WorkService } from "./modules/work.js";
import { assertNoSymlinkEscape } from "./modules/worktree.js";
import { startServer } from "./server.js";
import { isCanonicalEventCursor } from "./server-sse.js";

type Started = Awaited<ReturnType<typeof startServer>>;
type SseFrame = { id?: string; event?: string; data?: string; comment?: string };

type WebApiStreamModule = {
  HEARTBEAT_TIMEOUT_MS: number;
  openEventStream: (
    since: number,
    onEvent: (event: unknown) => void,
    onState: (open: boolean, reason?: "error" | "heartbeat_timeout") => void,
    onProgress?: {
      snapshot: (frame: unknown) => void;
      delta: (frame: unknown) => void;
      done: (frame: unknown) => void;
    },
    options?: {
      heartbeatTimeoutMs?: number;
      EventSourceCtor?: typeof EventSource;
      onResync?: (frame: unknown) => void;
    },
  ) => () => void;
};

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const originalHome = process.env.KEELBAY_HOME;
const tempDirs: string[] = [];
const runningServers: Started[] = [];

function stopServer(started: Started): Promise<void> {
  return new Promise((resolveStop, rejectStop) => {
    started.server.close((err) => (err ? rejectStop(err) : resolveStop()));
  });
}

afterEach(async () => {
  for (const srv of runningServers.splice(0)) {
    await stopServer(srv).catch(() => {});
  }
  if (originalHome === undefined) delete process.env.KEELBAY_HOME;
  else process.env.KEELBAY_HOME = originalHome;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out.sort();
}

function ownerAuthHeader(home: string): string {
  const key = readFileSync(join(home, "control", "owner.key"), "utf8").trim();
  return `Bearer ${key}`;
}

async function postJson<T>(port: number, home: string, path: string, body: unknown): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: ownerAuthHeader(home),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`POST ${path} failed (${res.status}): ${text}`);
  }
  return JSON.parse(text) as T;
}

function initTempGitRepo(): string {
  const repoDir = mkdtempSync(join(tmpdir(), "keelbay-w9-repo-"));
  tempDirs.push(repoDir);
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: repoDir,
      stdio: "pipe",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Keelbay W9 Test"]);
  git(["config", "user.email", "w9@keelbay.local"]);
  writeFileSync(join(repoDir, "README.md"), "# W9 Repo\n", "utf8");
  git(["add", "README.md"]);
  git(["commit", "-m", "initial commit"]);
  return repoDir;
}

async function readSseFrames(opts: {
  port: number;
  home: string;
  pathAndQuery: string;
  headers?: Record<string, string>;
  onConnected?: () => void;
  stopWhen: (frames: SseFrame[]) => boolean;
  timeoutMs?: number;
}): Promise<SseFrame[]> {
  return new Promise((resolveFrames, rejectFrames) => {
    const frames: SseFrame[] = [];
    let buffer = "";
    let done = false;
    let connectedFired = false;

    const finish = (err?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.destroy();
      if (err) rejectFrames(err);
      else resolveFrames(frames);
    };

    const timer = setTimeout(() => {
      finish(new Error(`SSE timed out after ${opts.timeoutMs ?? 5000}ms with ${frames.length} frames`));
    }, opts.timeoutMs ?? 5000);

    const req = request(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        path: opts.pathAndQuery,
        method: "GET",
        headers: {
          Authorization: ownerAuthHeader(opts.home),
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          finish(new Error(`Expected SSE 200, got ${res.statusCode}`));
          return;
        }
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buffer += chunk;
          let idx: number;
          while ((idx = buffer.indexOf("\n\n")) !== -1) {
            const rawBlock = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            const frame: SseFrame = {};
            const dataLines: string[] = [];
            for (const line of rawBlock.split("\n")) {
              if (line.startsWith(":")) frame.comment = line.slice(1).trim();
              else if (line.startsWith("id:")) frame.id = line.slice(3).trim();
              else if (line.startsWith("event:")) frame.event = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length > 0) frame.data = dataLines.join("\n");
            frames.push(frame);
            if (!connectedFired && frame.event === "turn_progress_snapshot") {
              connectedFired = true;
              opts.onConnected?.();
            }
            if (opts.stopWhen(frames)) {
              finish();
              return;
            }
          }
        });
        res.on("error", (err) => {
          if (!done) finish(err);
        });
      },
    );
    req.on("error", (err) => {
      if (!done) finish(err);
    });
    req.end();
  });
}

describe("Keelbay Wave 9 Expansion Root-Fix Closure (release-candidate)", () => {
  it("W9-DEFECT-02: worktree rejects dangling symlink escapes fail-closed and skips untracked dangling symlinks in diff", async () => {
    const repoRoot = initTempGitRepo();
    const isolationRoot = mkdtempSync(join(tmpdir(), "keelbay-w9-iso-"));
    const outsideBase = mkdtempSync(join(tmpdir(), "keelbay-w9-outside-"));
    const home = mkdtempSync(join(tmpdir(), "keelbay-w9-d2-home-"));
    tempDirs.push(isolationRoot, outsideBase, home);
    process.env.KEELBAY_HOME = home;

    const outsideTarget = join(outsideBase, "nonexistent-escape-target");
    const danglingLeaf = join(isolationRoot, "wt-dangling");
    const danglingParent = join(isolationRoot, "sub-dangling");
    symlinkSync(outsideTarget, danglingLeaf);
    symlinkSync(outsideTarget, danglingParent);

    // Confirm both symlinks are genuinely dangling (`existsSync === false`).
    expect(existsSync(danglingLeaf)).toBe(false);
    expect(existsSync(danglingParent)).toBe(false);

    const srv = await startServer(0, { seedDemo: false, native: () => [] });
    runningServers.push(srv);
    const workSvc = srv.runtime.modules.service<WorkService>("work")!;

    // 1) createWorktree must fail closed with `symlink_escape` without creating `outsideTarget`.
    await expect(
      workSvc.worktrees.createWorktree({
        repoRoot,
        isolationRoot,
        slug: "wt-dangling",
      }),
    ).rejects.toThrow(/symlink_escape/);
    expect(existsSync(outsideTarget)).toBe(false);

    // 2) registerWorktree through a dangling parent symlink must fail closed with `symlink_escape`.
    await expect(
      workSvc.worktrees.registerWorktree({
        repoRoot,
        isolationRoot,
        worktreePath: join(danglingParent, "nested-wt"),
      }),
    ).rejects.toThrow(/symlink_escape/);

    // 2b) CHIEF-V12-P1-01: Multi-level non-existent subdirectories under isolationRoot must return the
    //     full resolved candidate path beneath canonicalRoot (never truncated at the first missing parent).
    const canonicalIsoRoot = realpathSync(isolationRoot);
    const multiLevelTarget = join(isolationRoot, "nested", "deeper", "wt-future");
    expect(assertNoSymlinkEscape(isolationRoot, multiLevelTarget, false)).toBe(
      resolve(canonicalIsoRoot, "nested", "deeper", "wt-future"),
    );
    expect(() => assertNoSymlinkEscape(isolationRoot, join(danglingParent, "nested", "deep"), false)).toThrow(
      /symlink_escape/,
    );

    // 3) Legitimate worktree with both a normal untracked file and a dangling symlink inside it
    //    must compute diff cleanly, include the real file, and never crash or follow the dangling link.
    const legit = await workSvc.worktrees.createWorktree({
      repoRoot,
      isolationRoot,
      slug: "wt-legit",
    });
    writeFileSync(join(legit.worktreePath, "good.txt"), "hello-w9-diff\n", "utf8");
    symlinkSync(outsideTarget, join(legit.worktreePath, "dangling-untracked-link"));
    const report = await workSvc.worktrees.diff(legit.id);
    expect(report.diff).toContain("hello-w9-diff");
    expect(report.diff).not.toContain("nonexistent-escape-target");
    expect(existsSync(outsideTarget)).toBe(false);
  });

  it("W9-DEFECT-03: openEventStream re-arms watchdog on onerror, guards malformed JSON, and data.ts enforces generation/reconnect/resync invariants", async () => {
    const apiModulePath = join(REPO_ROOT, "apps/web/src/api.ts");
    const apiMod = (await import(apiModulePath)) as WebApiStreamModule;

    // Virtual timer harness mirroring w6-expansion-root-fixes.test.ts
    let now = 0;
    let nextId = 1;
    const timers = new Map<number, { fireAt: number; fn: () => void }>();
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      const tid = nextId++;
      timers.set(tid, { fireAt: now + Math.max(0, ms ?? 0), fn });
      return tid as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((tid?: ReturnType<typeof setTimeout>) => {
      timers.delete(tid as unknown as number);
    }) as typeof clearTimeout;

    const advance = (ms: number) => {
      const target = now + ms;
      while (true) {
        let earliestId: number | undefined;
        let earliestAt = Infinity;
        for (const [tid, t] of timers) {
          if (t.fireAt <= target && t.fireAt < earliestAt) {
            earliestAt = t.fireAt;
            earliestId = tid;
          }
        }
        if (earliestId === undefined) break;
        const entry = timers.get(earliestId)!;
        timers.delete(earliestId);
        now = entry.fireAt;
        entry.fn();
      }
      now = target;
    };

    try {
      const listeners = new Map<string, Array<(ev: MessageEvent) => void>>();
      let closeCalls = 0;
      let latestSource: FakeEventSource | undefined;

      class FakeEventSource {
        onopen: (() => void) | null = null;
        onerror: (() => void) | null = null;
        onmessage: (() => void) | null = null;
        constructor(readonly url: string) {
          latestSource = this;
        }
        addEventListener(type: string, fn: (ev: MessageEvent) => void) {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        }
        emit(type: string, data = "{}") {
          for (const fn of listeners.get(type) ?? []) {
            fn({ data } as MessageEvent);
          }
        }
        close() {
          closeCalls += 1;
        }
      }

      const states: Array<[boolean, string | undefined]> = [];
      const busEvents: unknown[] = [];
      const progressCalls: string[] = [];

      apiMod.openEventStream(
        0,
        (ev) => busEvents.push(ev),
        (open, reason) => states.push([open, reason]),
        {
          snapshot: () => progressCalls.push("snapshot"),
          delta: () => progressCalls.push("delta"),
          done: () => progressCalls.push("done"),
        },
        {
          heartbeatTimeoutMs: 80,
          EventSourceCtor: FakeEventSource as unknown as typeof EventSource,
        },
      );

      expect(latestSource).toBeDefined();
      latestSource!.onopen?.();
      expect(states).toEqual([[true, undefined]]);

      // Malformed JSON frames must NOT throw and must keep the stream alive.
      expect(() => latestSource!.emit("bus", "{bad-json")).not.toThrow();
      expect(() => latestSource!.emit("turn_progress_snapshot", "{bad-json")).not.toThrow();
      expect(() => latestSource!.emit("turn_progress", "{bad-json")).not.toThrow();
      expect(() => latestSource!.emit("turn_progress_done", "{bad-json")).not.toThrow();
      expect(busEvents).toEqual([]);
      expect(progressCalls).toEqual([]);

      // Simulate browser socket drop -> EventSource fires onerror and stalls in CONNECTING.
      advance(40);
      latestSource!.onerror?.();
      expect(states).toEqual([
        [true, undefined],
        [false, "error"],
      ]);
      // Watchdog MUST remain armed (1 pending timer) so stalled CONNECTING trips heartbeat_timeout!
      expect(timers.size).toBe(1);
      expect(closeCalls).toBe(0);

      advance(79);
      expect(closeCalls).toBe(0);
      advance(1);
      expect(closeCalls).toBe(1);
      expect(states).toEqual([
        [true, undefined],
        [false, "error"],
        [false, "heartbeat_timeout"],
      ]);
      expect(timers.size).toBe(0);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }

    // Verify data.ts generation fencing, onProgress guarding, bounded heartbeat_timeout reconnect,
    // and post-refresh onResync cursor advancement (CHIEF-ADDENDUM #2).
    const dataTs = readFileSync(join(REPO_ROOT, "apps/web/src/data.ts"), "utf8");
    expect(dataTs).toContain("let streamGeneration = 0;");
    expect(dataTs).toContain("let streamReconnectTimer = 0;");
    expect(dataTs).toContain("let activeStreamProbe: AbortController | null = null;");
    expect(dataTs).toContain("function cancelStreamActivity()");
    expect(dataTs).toContain("const isCurrentStream = () => gen === streamGeneration && streamEpoch === authRevokeEpoch;");
    expect(dataTs).toContain("const isCurrentProbe = () => probeGen === streamGeneration && probeEpoch === authRevokeEpoch;");
    expect(dataTs).toContain('if (reason === "heartbeat_timeout" && !ui.streamOpen && !streamReconnectTimer)');
    expect(dataTs).toContain("applyProgressSnapshot(frame);");
    expect(dataTs).toContain("applyProgressDelta(frame);");
    expect(dataTs).toContain("applyProgressDone(frame);");
    expect(dataTs).toContain("const prevSeenSeq = ui.seenSeq;");
    expect(dataTs).toContain("const prevSnap = ui.snapshot;");
    expect(dataTs).toContain("if (targetSeq > ui.seenSeq) ui.seenSeq = targetSeq;");
    expect(dataTs).toContain("if (ui.seenSeq > prevSeenSeq) {");
  });

  it("W9-DEFECT-04: rejects whitespace-padded :memory: bypass, omits id on resync, detects pruned explicit ?since=0, and redacts revoked turn_progress_done", async () => {
    // 1) Exact SQLite `:memory:` matching (leading/trailing whitespace is a disk filename in SQLite).
    expect(isMemorySqlitePath(":memory:")).toBe(true);
    expect(isMemorySqlitePath("file::memory:")).toBe(true);
    expect(isMemorySqlitePath(" :memory:")).toBe(false);
    expect(isMemorySqlitePath(":memory: ")).toBe(false);
    expect(isMemorySqlitePath("\t:memory:")).toBe(false);
    expect(isMemorySqlitePath(" file::memory:")).toBe(false);
    expect(() => new WriterLease(" file:/tmp/w9-whitespace-uri.db")).toThrow(/Unsupported disk SQLite URI/);

    // 2) Canonical cursor detector distinguishes explicit `?since=0` from omitted/malformed cursors.
    expect(isCanonicalEventCursor("0")).toBe(true);
    expect(isCanonicalEventCursor("42")).toBe(true);
    expect(isCanonicalEventCursor(" 7 ")).toBe(true);
    expect(isCanonicalEventCursor(undefined)).toBe(false);
    expect(isCanonicalEventCursor(null)).toBe(false);
    expect(isCanonicalEventCursor("")).toBe(false);
    expect(isCanonicalEventCursor("bad")).toBe(false);

    // 3) Live SSE against pruned SQLite DB: explicit `?since=0` emits `event: resync` (without `id:`),
    //    whereas an omitted cursor does NOT spuriously emit `event_history_pruned`.
    const home = mkdtempSync(join(tmpdir(), "keelbay-w9-d4-"));
    tempDirs.push(home);
    process.env.KEELBAY_HOME = home;

    const first = await startServer(0, { seedDemo: false, native: () => [] });
    runningServers.push(first);
    for (let i = 0; i < 10; i += 1) {
      first.runtime.bus.moduleChanged("w9_prune", `ev_${i}`);
    }
    first.runtime.persist();
    const dbPath = first.runtime.paths.db;
    await stopServer(first);
    runningServers.pop();

    const pruneDb = new DatabaseSync(dbPath);
    try {
      pruneDb.exec("DELETE FROM events WHERE seq <= 5;");
    } finally {
      pruneDb.close();
    }

    const pruned = await startServer(0, { seedDemo: true, native: () => [], sseHeartbeatIntervalMs: 120 });
    runningServers.push(pruned);

    const explicitZeroFrames = await readSseFrames({
      port: pruned.port,
      home,
      pathAndQuery: "/api/events/stream?since=0",
      stopWhen: (frames) => frames.some((f) => f.event === "turn_progress_snapshot"),
    });
    const zeroResync = explicitZeroFrames.find((f) => f.event === "resync");
    expect(zeroResync).toBeDefined();
    expect(zeroResync?.id).toBeUndefined();
    expect(JSON.parse(zeroResync!.data!)).toMatchObject({
      reason: "event_history_pruned",
      requestedSince: 0,
      earliestAvailableSeq: 6,
    });

    const omittedCursorFrames = await readSseFrames({
      port: pruned.port,
      home,
      pathAndQuery: "/api/events/stream",
      stopWhen: (frames) => frames.some((f) => f.event === "turn_progress_snapshot"),
    });
    expect(omittedCursorFrames.some((f) => f.event === "resync")).toBe(false);

    // 4) Revoking communication emits a schema-complete teardown `turn_progress_done` frame
    //    for a previously visible turn (including `attemptId`, `seq`, `bindingEpoch`, `reason`, `scope`),
    //    while suppressing `turn_progress_done` for never-visible unauthorized turns.
    const leadSession = [...pruned.runtime.bus.sessions.values()].find((s) => s.id === "s_lead");
    expect(leadSession).toBeDefined();
    const revFrames = await readSseFrames({
      port: pruned.port,
      home,
      pathAndQuery: "/api/events/stream",
      onConnected: () => {
        pruned.runtime.turnProgress.ingest({
          sessionId: "s_lead",
          conversationId: "room_dev",
          turnRunId: "w9_rev_run",
          attemptId: "w9_rev_attempt",
          bindingEpoch: leadSession!.bindingEpoch ?? 1,
          deliveryConfirmed: true,
          delta: { kind: "text_delta", text: "streaming chunk" },
          at: Date.now(),
        });
        pruned.runtime.turnProgress.flush("w9_rev_run");
        void pruned.runtime.bus.setCommunicationEnabled("s_lead", false);
      },
      stopWhen: (frames) =>
        frames.some((f) => f.event === "turn_progress_done" && (f.data ?? "").includes("w9_rev_run")),
    });
    const doneFrame = revFrames.find(
      (f) => f.event === "turn_progress_done" && (f.data ?? "").includes("w9_rev_run"),
    );
    expect(doneFrame).toBeDefined();
    const donePayload = JSON.parse(doneFrame!.data!) as Record<string, unknown>;
    expect(donePayload).toMatchObject({
      sessionId: "s_lead",
      turnRunId: "w9_rev_run",
      attemptId: "w9_rev_attempt",
      reason: "revoked",
      scope: "session",
    });
    expect(typeof donePayload.seq).toBe("number");
    expect(typeof donePayload.bindingEpoch).toBe("number");
  });

  it("W9-DEFECT-05: aside preserves authorized message text under inline-only attachment omission and strips docs when room admission is revoked mid-async", async () => {
    const home = mkdtempSync(join(tmpdir(), "keelbay-w9-d5-"));
    tempDirs.push(home);
    process.env.KEELBAY_HOME = home;

    let onAsyncRank: (() => void) | undefined;
    const srv = await startServer(0, { seedDemo: true, native: () => [] });
    runningServers.push(srv);
    const { bus, modules } = srv.runtime;

    const art = await postJson<{ id: string }>(srv.port, home, "/api/artifacts", {
      name: "secret_spec.txt",
      mime: "text/plain",
      contentBase64: Buffer.from("ATTACHMENT_BODY_ONLY_FOR_FULL_ACCESS", "utf8").toString("base64"),
      conversationId: "room_dev",
      createdBy: "user",
    });
    const sent = await bus.send({
      conversationId: "room_dev",
      senderId: "user",
      target: { kind: "room", id: "room_dev" },
      text: "Authorized release window decision recorded for deployment rollout schedule.",
      artifactIds: [art.id],
      idempotencyKey: "w9_aside_msg_1",
    });

    const workSvc = modules.service<WorkService>("work")!;
    const ctxSvc = modules.service<Context>("context")!;
    const nlQuestion = "What release window decision was recorded for the deployment rollout?";

    // 1) Sync parity baseline: inline-only turn (no `keelbay_artifact_get` in `allowed`)
    //    preserves authorized message text while skipping attachment bytes.
    const inlineOrigin = { id: "turn_w9_inline", allowed: ["keelbay_aside_ask"] as const };
    const syncRes = await workSvc.aside.ask(
      "s_builder",
      { roomId: "room_dev", question: nlQuestion },
      inlineOrigin,
    );
    expect(syncRes.grounded).toBe(true);
    expect(syncRes.citations.some((c) => c.kind === "message")).toBe(true);
    expect(JSON.stringify(syncRes)).not.toContain("ATTACHMENT_BODY_ONLY_FOR_FULL_ACCESS");

    // 2) Mount async semantic reranker and verify identical message preservation in TRUE async mode!
    let rerankCalls = 0;
    modules.mount(
      semanticPlugin({
        revision: "w9-async-test-v1",
        rerank: async (_query, visible) => {
          rerankCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          onAsyncRank?.();
          return visible.map(() => 0.9);
        },
      }),
    );
    const learningRuntime = modules.service("learning")!.runtime;
    learningRuntime.configure({
      expectedRevision: learningRuntime.policy.revision,
      enabled: learningRuntime.policy.enabled,
      dailySteps: learningRuntime.policy.dailySteps,
      idleSeconds: learningRuntime.policy.idleSeconds,
      paused: learningRuntime.policy.paused,
      semantic: true,
    });

    const asyncInlineRes = await workSvc.aside.ask(
      "s_builder",
      { roomId: "room_dev", question: nlQuestion },
      inlineOrigin,
    );
    expect(rerankCalls).toBe(1);
    expect(asyncInlineRes.grounded).toBe(true);
    expect(asyncInlineRes.citations.some((c) => c.kind === "message")).toBe(true);
    expect(JSON.stringify(asyncInlineRes)).not.toContain("ATTACHMENT_BODY_ONLY_FOR_FULL_ACCESS");

    // 3) Start a work assigned to s_builder, then revoke s_builder's room admission mid-async
    //    inside the reranker callback -> post-await gate must fail closed with 0 citations,
    //    grounded=false, workState=undefined, and explicit room/work revocation drift reasons!
    const startedWork = await postJson<{ workId: string }>(srv.port, home, "/api/tools/keelbay_work_start", {
      roomId: "room_dev",
      objective: "Verify async room revocation fail-closed for deployment rollout schedule",
      assignee: "s_builder",
      requiredItems: ["brief"],
      inputs: [{ messageId: sent.message.id, revision: sent.message.revision }],
      idempotencyKey: "w9_aside_work_1",
    });

    let revokedMidAsync = false;
    onAsyncRank = () => {
      if (!revokedMidAsync) {
        revokedMidAsync = true;
        bus.leaveRoom({ conversationId: "room_dev", participantId: "p_builder" });
      }
    };

    const postRevokeRes = await workSvc.aside.ask("s_builder", {
      roomId: "room_dev",
      workId: startedWork.workId,
      question: nlQuestion,
    });
    expect(rerankCalls).toBe(2);
    expect(revokedMidAsync).toBe(true);
    expect(postRevokeRes.grounded).toBe(false);
    expect(postRevokeRes.citations).toEqual([]);
    expect(postRevokeRes.workState).toBeUndefined();
    expect(postRevokeRes.needsVerification).toBe(true);
    expect(postRevokeRes.driftReasons).toContain("room_access_revoked");
    expect(postRevokeRes.driftReasons).toContain("work_revoked_or_unavailable");

    // 4) Non-member Context project trust admission vs revocation:
    //    s_builder has left room_dev -> rejected without Context scope, admitted with active
    //    project trust policy (with zero unauthorized count oracle), and rejected again once revoked.
    onAsyncRank = undefined;
    expect(() =>
      workSvc.aside.ask("s_builder", { roomId: "room_dev", question: nlQuestion }),
    ).toThrow(/purpose_denied/);

    const proj = ctxSvc.project({
      title: "W9 Revoke Project",
      sources: ["room_dev"],
    });
    ctxSvc.setProjectTrustPolicy({
      projectId: proj.id,
      allowedSources: ["room_dev"],
      excludedSources: [],
      targetSessions: ["s_builder"],
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      objective: "Temporary room context grant",
    });
    const grantedNonMemberRes = await workSvc.aside.ask("s_builder", {
      roomId: "room_dev",
      question: nlQuestion,
    });
    expect(grantedNonMemberRes.readOnly).toBe(true);
    expect(grantedNonMemberRes.omittedUnauthorizedCount).toBe(0);

    ctxSvc.revokeProjectTrustPolicy(proj.id);
    expect(() =>
      workSvc.aside.ask("s_builder", { roomId: "room_dev", question: nlQuestion }),
    ).toThrow(/purpose_denied/);
  });

  it("W9-DEFECT-01 & W9-DEFECT-06 & UX Addenda: enforces flex-shrink:0, wrapping .tabs, RTL bidi isolation, search/composer 400% polish, and CSS_PX_FONT_HITS === 0", () => {
    const cssFiles = walkFiles(join(REPO_ROOT, "apps/web/src")).filter((f) => f.endsWith(".css"));
    const pxFontHits: string[] = [];
    for (const file of cssFiles) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, i) => {
        if (/font-size\s*:\s*[^;]*\b\d+(?:\.\d+)?px\b/i.test(line)) {
          pxFontHits.push(`${relative(REPO_ROOT, file)}:${i + 1}: ${line.trim()}`);
        }
      });
    }
    expect(pxFontHits).toEqual([]);

    const workbenchCss = readFileSync(join(REPO_ROOT, "apps/web/src/workbench.css"), "utf8");
    const protoCss = readFileSync(join(REPO_ROOT, "apps/web/src/prototype.css"), "utf8");

    // W9-DEFECT-01 + UX-ADDENDUM #1
    expect(workbenchCss).toMatch(/\.worktree-tree,\s*\.active-works-tree\s*\{[^}]*max-height:\s*min\(10rem,\s*35vh\);/s);
    expect(workbenchCss).toMatch(/\.wt-row,\s*\.aw-row\s*\{[^}]*flex-shrink:\s*0;/s);
    expect(workbenchCss).toMatch(/\.rp-preview-pane\s*>\s*\*\s*\{[^}]*flex-shrink:\s*0;/s);
    expect(protoCss).toMatch(/\.room-nav\s*\{[^}]*flex-shrink:\s*0;/s);
    expect(protoCss).toMatch(/\.session-row\s*\{[^}]*flex-shrink:\s*0;/s);
    expect(protoCss).toMatch(/\.archived-row\s*\{[^}]*flex-shrink:\s*0;/s);
    expect(protoCss).toMatch(/\.activity-row\s*\{[^}]*flex-shrink:\s*0;/s);

    // W9-DEFECT-06 + UX-ADDENDUM #2
    expect(protoCss).toMatch(/\.tabs\s*\{[^}]*flex-wrap:\s*wrap;[^}]*border-radius:\s*20px;/s);
    expect(protoCss).toMatch(/\.view-toolbar\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/s);

    // UX-ADDENDUM #3 (RTL avatar/provider-logo bidi isolation)
    expect(protoCss).toMatch(/\.provider-logo\s*\{[^}]*direction:\s*ltr;\s*unicode-bidi:\s*isolate;/s);
    expect(protoCss).toMatch(/\.avatar\s*\{[^}]*direction:\s*ltr;\s*unicode-bidi:\s*isolate;/s);

    // UX-EXACT-CSS-RECIPE #1 & #2
    expect(workbenchCss).toMatch(
      /#contentShell\[data-active-view="delivery"\]\s*\.composer:not\(:focus-within\):not\(\.has-draft\)\s*textarea\s*\{[^}]*min-height:\s*min\(2\.25rem,\s*11dvh\);[^}]*max-height:\s*min\(2\.75rem,\s*13dvh\);[^}]*white-space:\s*nowrap;[^}]*text-overflow:\s*ellipsis;/s,
    );
    expect(protoCss).toMatch(/\.search\s*\{[^}]*padding:\s*7px\s+min\(12px,\s*5cqi\);[^}]*gap:\s*4px\s+min\(8px,\s*3cqi\);/s);
    expect(protoCss).toMatch(/\.search\s+input\s*\{[^}]*font-size:\s*min\(0\.8125rem,\s*9\.5cqi\);[^}]*overflow:\s*hidden;\s*text-overflow:\s*ellipsis;/s);
  });
});
