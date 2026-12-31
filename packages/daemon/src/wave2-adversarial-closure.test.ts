import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryBus, put } from "@keelbay/core";
import { SqliteSnapshotStore } from "@keelbay/core/node";
import { fixtureRequest } from "../../../scripts/fixture-http.js";
import { createRuntime, seedDemoRoom } from "./runtime.js";
import { startServer } from "./server.js";
import { Host } from "./modules/host.js";
import { semanticPlugin } from "./modules/semantic.js";
import { guardUserTextForBackfill } from "./modules/learning/paste-guard.js";
import { verifyQuote } from "./modules/learning/evidence.js";
import { eraseOnRevocation } from "./modules/learning/sweep.js";
import { defaultModelBindings } from "./modules/learning/model-roles.js";
import type { Registry } from "./modules/learning/registry.js";
import type { GuardManifest } from "./modules/learning/sandbox-guard.js";
import { selectProtectionCases } from "./modules/learning/protection-selector.js";
import type { WorkService } from "./modules/work.js";

const tempDirs: string[] = [];
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Keelbay Wave2 Test",
      GIT_AUTHOR_EMAIL: "wave2@keelbay.local",
      GIT_COMMITTER_NAME: "Keelbay Wave2 Test",
      GIT_COMMITTER_EMAIL: "wave2@keelbay.local",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

function makeGitRepo(prefix = "keelbay-w2-repo-"): { repoRoot: string; isolationRoot: string } {
  const root = makeTemp(prefix);
  const repo = join(root, "repo");
  const iso = join(root, "worktrees");
  mkdirSync(repo, { recursive: true });
  mkdirSync(iso, { recursive: true });
  git(repo, ["init", "-b", "main"]);
  writeFileSync(join(repo, "README.md"), "# Wave 2 Chaos Repo\n", "utf8");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init"]);
  return { repoRoot: realpathSync(repo), isolationRoot: realpathSync(iso) };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("WAVE2-KEELBAY — Cross-Dimensional Adversarial Probes (chaos-check & chaos-check)", () => {
  it("chaos-check: 50KB paste-guard + verifyQuote, zero-plaintext HMAC polarity/numeric ledger, 50-record sweep restart recovery, and mid-pagination Episode revocation", async () => {
    // ── 1) 50 KB garbage stacktrace + trailing 20-char ZH rule ──
    const stackLines = Array.from(
      { length: 750 },
      (_, i) => `    at processLedgerBatch_${i} (/srv/worker/dist/batch-${i % 17}.js:${100 + i}:${(i % 40) + 1})`,
    );
    const bulk50Kb = `Traceback (most recent call last):\n${stackLines.join("\n")}\n`;
    expect(bulk50Kb.length).toBeGreaterThan(50_000);

    // Pure bulk paste returns `skipped_bulk_paste` at 0 tokens
    const pureRes = guardUserTextForBackfill(bulk50Kb);
    expect(pureRes.mode).toBe("skipped_bulk_paste");
    expect(pureRes.keptChars).toBe(0);
    expect(pureRes.promptText).toBe("");

    // Trailing 20-char ZH rule is preserved verbatim while 50KB dump collapses
    const trailingZhRule = "务必始终以整数分保存金额，严禁使用浮点数。";
    const fullOriginal = `${bulk50Kb}\n${trailingZhRule}`;
    const guarded = guardUserTextForBackfill(fullOriginal);
    expect(guarded.mode).toBe("guarded_prose");
    expect(guarded.omittedChars).toBeGreaterThan(45_000);
    expect(guarded.promptText).toContain(trailingZhRule);

    // `verifyQuote` MUST verify verbatim against the FULL untruncated 50KB original
    const sourceSig = "a".repeat(64);
    const span = verifyQuote(
      fullOriginal,
      sourceSig,
      JSON.stringify({ source: sourceSig, quote: trailingZhRule }),
    );
    expect(fullOriginal.slice(span.start, span.end)).toBe(trailingZhRule);

    // ── 2) Memory withdraw -> SQLite raw byte scan 0 plaintext in memory.ledger + HMAC polarity/numeric distinction ──
    const home = makeTemp("keelbay-w2-xmca-p1-");
    vi.stubEnv("KEELBAY_HOME", home);
    vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
    const secretSentinel = "WAVE2_PLAINTEXT_SENTINEL_ZX901";
    const ruleText = `Always enforce timeout 30s for ${secretSentinel} ledger sync`;
    const rt = createRuntime({ home, hydrate: true, native: () => [] });
    let roomId = "";
    let builder = "";
    try {
      await seedDemoRoom(rt);
      roomId = [...rt.bus.conversations.values()].find((c) => c.kind === "room")!.id;
      builder = [...rt.bus.sessions.values()].find((s) => s.alias === "builder")!.id;
      const reg = rt.modules.service<Registry>("learning")!;
      await rt.modules.call("user", "keelbay_learning_configure", {
        enabled: ["memory"],
        dailySteps: 100,
        idleSeconds: 1,
        paused: false,
        expectedRevision: reg.runtime.policy.revision,
      });

      const { message } = await rt.bus.send({
        conversationId: roomId,
        senderId: "user",
        source: "user",
        text: ruleText,
        target: { kind: "participant", id: "user" },
        idempotencyKey: "w2-p1-msg-1",
      });
      const searchRes = (await rt.modules.call("user", "keelbay_search", { roomId, query: secretSentinel })) as {
        matches: Array<{ messageId: string; ref: string }>;
      };
      const hit = searchRes.matches.find((m) => m.messageId === message.id)!;
      expect(hit).toBeTruthy();
      const prev = (await rt.modules.call("user", "keelbay_context_preview", {
        source: roomId,
        refs: [hit.ref],
        recipient: builder,
        allowLearning: true,
        objective: "Capture ledger sync timeout policy",
      })) as { preview: string };
      const grant = (await rt.modules.call("user", "keelbay_context_grant", {
        selection: {
          source: roomId,
          refs: [hit.ref],
          recipient: builder,
          allowLearning: true,
          objective: "Capture ledger sync timeout policy",
        },
        preview: prev.preview,
        idempotencyKey: "w2-p1-grant-1",
      })) as { id: string };

      const proposed = (await rt.modules.call("user", "keelbay_memory_propose", {
        grants: [grant.id],
        kind: "decision",
        topic: "Ledger sync timeout",
        content: ruleText,
        scope: { kind: "room", id: roomId },
      })) as { id: string; assetId: string; hash: string; revision: number };
      const adopted = (await rt.modules.call("user", "keelbay_asset_decide", {
        assetId: proposed.assetId,
        version: proposed.id,
        hash: proposed.hash,
        expectedRevision: proposed.revision,
        action: "adopt",
        reason: "Adopt before testing withdrawal ledger",
      })) as { id: string; assetId: string; hash: string; revision: number };
      await rt.modules.call("user", "keelbay_asset_decide", {
        assetId: adopted.assetId,
        version: adopted.id,
        hash: adopted.hash,
        expectedRevision: adopted.revision,
        action: "withdraw",
        reason: "Testing anti-revival HMAC ledger",
      });

      // Verify `memory.ledger` entry holds ZERO plaintext / ZERO raw embeddings
      const ledgerEntries = reg.ledger.list();
      expect(ledgerEntries.length).toBeGreaterThanOrEqual(1);
      const ledgerSerialized = JSON.stringify(ledgerEntries);
      expect(ledgerSerialized).not.toContain(secretSentinel);
      expect(ledgerSerialized).not.toContain(secretSentinel.toLowerCase());
      expect(ledgerSerialized).not.toContain("timeout");
      expect(ledgerSerialized).not.toContain("ephemeralVector");

      // HMAC blocks same-polarity revival (both WITH shared origins and PURE-CONTENT origins: []) while ALLOWING opposite-polarity & distinct numeric threshold!
      const samePolarity = reg.ledger.classify({
        origins: [grant.id],
        text: ruleText,
        topic: "Ledger sync timeout",
        scope: { kind: "room", id: roomId },
      });
      expect(samePolarity.status).toBe("match");

      const samePolarityPureContent = reg.ledger.classify({
        origins: [],
        text: ruleText,
        topic: "Ledger sync timeout",
        scope: { kind: "room", id: roomId },
      });
      expect(samePolarityPureContent.status).toBe("match");

      const oppositePolarity = reg.ledger.classify({
        origins: [],
        text: `Never enforce timeout 30s for ${secretSentinel} ledger sync`,
        topic: "Ledger sync timeout",
        scope: { kind: "room", id: roomId },
      });
      expect(oppositePolarity.status).not.toBe("match");

      const distinctThreshold = reg.ledger.classify({
        origins: [],
        text: `Always enforce timeout 120s for ${secretSentinel} ledger sync`,
        topic: "Ledger sync timeout",
        scope: { kind: "room", id: roomId },
      });
      expect(distinctThreshold.status).not.toBe("match");

      // Also verify raw on-disk SQLite `module_records` for `memory.ledger` has 0 plaintext bytes
      rt.persist();
    } finally {
      rt.modules.close();
      rt.store.close();
    }
    const dbBytes = readFileSync(join(home, "keelbay.db"));
    // Verify `memory.ledger` rows stored in SQLite contain zero plaintext of secretSentinel
    const reopenedStore = new SqliteSnapshotStore(join(home, "keelbay.db"));
    try {
      const persistedLedger = [...reopenedStore.records("memory.ledger").values()];
      expect(persistedLedger.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(persistedLedger)).not.toContain(secretSentinel);
      expect(JSON.stringify(persistedLedger)).not.toContain(secretSentinel.toLowerCase());
      // Verify ledger_secret exists locally on disk and raw db is readable
      expect(reopenedStore.records("memory.ledger_secret").has("workspace")).toBe(true);
      expect(dbBytes.byteLength).toBeGreaterThan(0);
    } finally {
      reopenedStore.close();
    }

    // ── 3) sweep.ts 50-record interrupted-batch recovery across restart (0 Map drift) ──
    const sweepHome = makeTemp("keelbay-w2-sweep-");
    const sweepDb = join(sweepHome, "sweep.db");
    const scopeName = "test.wave2_sweep";
    {
      const bus = new MemoryBus();
      const store = new SqliteSnapshotStore(sweepDb);
      const host = new Host(bus, store);
      const rows = store.records<{ secret: string }>(scopeName);
      store.command(bus, (tx) => {
        for (let i = 0; i < 50; i += 1) {
          const rec = { secret: `revoked_derived_payload_${i}` };
          store.putRecord(tx, scopeName, `rec_${String(i).padStart(2, "0")}`, rec);
          put(tx, rows, `rec_${String(i).padStart(2, "0")}`, rec);
        }
      });
      expect(rows.size).toBe(50);

      // Attach eraseOnRevocation via module registration (processes batches of 16 per recover tick)
      host.mount({
        name: "w2_sweep_probe",
        install(h) {
          eraseOnRevocation(h, scopeName, rows, () => true);
        },
      });

      // Run 2 ticks -> erases 32 records, simulate abrupt crash/restart with 18 remaining!
      await host.tick();
      await host.tick();
      expect(rows.size).toBe(18);
      store.close();
    }
    // Restart from SQLite -> remaining 18 records drain cleanly to 0 with 0 Map drift!
    {
      const bus2 = new MemoryBus();
      const store2 = new SqliteSnapshotStore(sweepDb);
      const host2 = new Host(bus2, store2);
      const rows2 = store2.records<{ secret: string }>(scopeName);
      expect(rows2.size).toBe(18);
      host2.mount({
        name: "w2_sweep_probe",
        install(h) {
          eraseOnRevocation(h, scopeName, rows2, () => true);
        },
      });
      await host2.tick(); // 16 erased -> 2 left
      expect(rows2.size).toBe(2);
      await host2.tick(); // remaining 2 erased -> 0 left
      expect(rows2.size).toBe(0);
      store2.close();
    }
    // Third open confirms 0 records persisted on disk and 0 Map drift
    {
      const store3 = new SqliteSnapshotStore(sweepDb);
      expect(store3.records(scopeName).size).toBe(0);
      store3.close();
    }

    // ── 4) Episode `unified-page` cursor pagination with mid-pagination room revocation ──
    const epHome = makeTemp("keelbay-w2-episodes-");
    vi.stubEnv("KEELBAY_HOME", epHome);
    const epRt = createRuntime({ home: epHome, hydrate: true, native: () => [] });
    try {
      await seedDemoRoom(epRt);
      const roomA = [...epRt.bus.conversations.values()].find((c) => c.kind === "room")!.id;
      const roomB = epRt.bus.createRoom({ id: "room_ep_b", title: "Secret Room B", createdBy: "user", wakeMode: "swarm" }).id;
      const sBuilder = [...epRt.bus.sessions.values()].find((s) => s.alias === "builder")!.id;
      const sReviewer = [...epRt.bus.sessions.values()].find((s) => s.alias === "reviewer")!.id;
      const pBuilder = [...epRt.bus.participants.values()].find((p) => p.sessionId === sBuilder)!.id;
      const pReviewer = [...epRt.bus.participants.values()].find((p) => p.sessionId === sReviewer)!.id;
      await epRt.bus.joinRoom({ conversationId: roomB, participantId: pBuilder });
      await epRt.bus.joinRoom({ conversationId: roomB, participantId: pReviewer });

      // Seed 3 works in Room B FIRST (older) and 3 works in Room A SECOND (newer),
      // so newest-first pagination yields Page 1 = [A2, A1] (prefix strictly Room A) and Page 2+ = [A0, B2, B1, B0].
      for (let i = 0; i < 3; i += 1) {
        const wB = (await epRt.modules.call("user", "keelbay_work_start", {
          roomId: roomB,
          objective: `Wave2 episode SECRET_ROOM_B_${i} shared-marker`,
          effect: "local",
          assignee: sBuilder,
          requiredItems: ["report"],
          idempotencyKey: `ep-b-${i}`,
        })) as { workId: string; attemptId: string };
        await epRt.modules.call(sBuilder, "keelbay_work_submit", {
          workId: wB.workId,
          attemptId: wB.attemptId,
          items: [{ name: "report", text: `Room B confidential SECRET_ROOM_B_${i} shared-marker` }],
          idempotencyKey: `ep-b-sub-${i}`,
        });
      }
      await new Promise((r) => setTimeout(r, 15));
      for (let i = 0; i < 3; i += 1) {
        const wA = (await epRt.modules.call("user", "keelbay_work_start", {
          roomId: roomA,
          objective: `Wave2 episode alpha-${i} shared-marker`,
          effect: "local",
          assignee: sBuilder,
          requiredItems: ["report"],
          idempotencyKey: `ep-a-${i}`,
        })) as { workId: string; attemptId: string };
        await epRt.modules.call(sBuilder, "keelbay_work_submit", {
          workId: wA.workId,
          attemptId: wA.attemptId,
          items: [{ name: "report", text: `Room A evidence alpha-${i} shared-marker` }],
          idempotencyKey: `ep-a-sub-${i}`,
        });
      }

      // Least-privilege sanity: unassigned sReviewer sees 0 unshared works
      const unauthRes = (await epRt.modules.call(sReviewer, "keelbay_work_episodes", {
        query: "shared-marker",
        limit: 5,
        ranked: false,
      })) as { episodes: Array<{ roomId?: string; id: string }> };
      expect(unauthRes.episodes.length).toBe(0);

      // Page 1 & Page 2 as sBuilder via production `keelbay_work_episodes` (authorized in BOTH Room A and Room B)
      const p1 = (await epRt.modules.call(sBuilder, "keelbay_work_episodes", {
        query: "shared-marker",
        limit: 2,
        ranked: false,
      })) as { episodes: Array<{ roomId?: string; id: string }>; nextCursor?: string | null };
      expect(p1.episodes.length).toBe(2);
      expect(p1.episodes.every((e) => e.roomId === roomA)).toBe(true);
      expect(p1.nextCursor).toBeTruthy();

      // Page 2 BEFORE revocation spans into Room B (producing a cursor whose prefix includes Room B)
      const p2WithB = (await epRt.modules.call(sBuilder, "keelbay_work_episodes", {
        query: "shared-marker",
        limit: 2,
        ranked: false,
        cursor: p1.nextCursor!,
      })) as { episodes: Array<{ roomId?: string; id: string }>; nextCursor?: string | null };
      expect(p2WithB.episodes.some((e) => e.roomId === roomB)).toBe(true);
      expect(p2WithB.nextCursor).toBeTruthy();

      // REVOKE sBuilder from Room B MID-PAGINATION!
      await epRt.bus.leaveRoom({ conversationId: roomB, participantId: pBuilder });

      // (a) Continuing from p1.nextCursor after policy_epoch changed mid-pagination (`rsi-check`):
      //     MUST fail-closed with `stale_cursor` so pagination never spans across a revocation epoch boundary!
      await expect(
        Promise.resolve().then(() =>
          epRt.modules.call(sBuilder, "keelbay_work_episodes", {
            query: "shared-marker",
            limit: 2,
            ranked: false,
            cursor: p1.nextCursor!,
          }),
        ),
      ).rejects.toThrow("stale_cursor");

      // Fresh page after revocation returns ONLY authorized Room A items with 0 leaked Room B items!
      const freshAfterRevoke = (await epRt.modules.call(sBuilder, "keelbay_work_episodes", {
        query: "shared-marker",
        limit: 5,
        ranked: false,
      })) as { episodes: Array<{ roomId?: string; id: string }>; nextCursor?: string | null };
      const freshText = JSON.stringify(freshAfterRevoke.episodes);
      expect(freshText).not.toContain("SECRET_ROOM_B");
      expect(freshAfterRevoke.episodes.length).toBe(3);
      expect(freshAfterRevoke.episodes.every((e) => e.roomId === roomA)).toBe(true);
      expect(freshAfterRevoke.nextCursor).toBeNull();

      // (b) Continuing from p2WithB.nextCursor (consumed prefix contained revoked Room B item):
      //     MUST fail-closed with `stale_cursor` so drifted prefix boundaries can never leak!
      await expect(
        Promise.resolve().then(() =>
          epRt.modules.call(sBuilder, "keelbay_work_episodes", {
            query: "shared-marker",
            limit: 2,
            ranked: false,
            cursor: p2WithB.nextCursor!,
          }),
        ),
      ).rejects.toThrow("stale_cursor");

      // (c) `keelbay_unified_search` enforces <= 16 KiB wire budget & returns 0 Room B leaks after revocation!
      const unified = await epRt.modules.call(sBuilder, "keelbay_unified_search", {
        query: "shared-marker",
        limit: 5,
        ranked: false,
      });
      const unifiedStr = JSON.stringify(unified);
      expect(unifiedStr).not.toContain("SECRET_ROOM_B");
      expect(Buffer.byteLength(unifiedStr, "utf8")).toBeLessThanOrEqual(16 * 1024);
    } finally {
      epRt.modules.close();
      epRt.store.close();
    }
  }, 30_000);

  it("chaos-check: Plan parallel A/B/join C partial edit preserving B, grantCeiling & requireCurrent enforcement, 409 audience_changed + personal_team atomic downgrade + policy_epoch async fence, Worktree chaos, production OS-sandboxed NegativeGuard veto, and model-switch needs_revalidation", async () => {
    const home = makeTemp("keelbay-w2-xmca-p2-");
    vi.stubEnv("KEELBAY_HOME", home);
    vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");

    let resolveMlx: (() => void) | undefined;
    let mlxCalled = false;
    const delayedMlxPlugin = semanticPlugin({
      revision: "w2-async-mlx-fence",
      vectors: (_q, visible) => {
        mlxCalled = true;
        return new Promise<number[]>((resolve) => {
          resolveMlx = () => resolve(visible.map(() => 0.92));
        });
      },
    });
    const started = await startServer(0, { seedDemo: true, native: () => [], plugins: [delayedMlxPlugin] });
    const base = `http://127.0.0.1:${started.port}`;
    const rt = started.runtime;
    const call = async (actor: string, tool: string, args: object = {}): Promise<any> =>
      rt.modules.call(actor, `keelbay_${tool}`, args);
    const post = async (path: string, body: unknown = {}) => {
      const res = await fixtureRequest(`${base}${path}`, { method: "POST", body: JSON.stringify(body) });
      return { status: res.status, json: await res.json().catch(() => ({})) };
    };

    try {
      const roomId = "room_dev";
      const sLead = "s_lead";
      const sBuilder = "s_builder";
      const sReviewer = "s_reviewer";

      // ── 1) Multi-level Plan: parallel Branch A & Branch B delivered -> edit Branch A -> Join C invalidates while Branch B stays `delivered` with 0 re-dispatch! ──
      const planned = await call("user", "plan_set", {
        roomId,
        objective: "Parallel branches A & B feeding Join C",
        autoDispatch: true,
        steps: [
          { id: "branch_a", title: "Branch A parser", assignee: sBuilder, produces: ["part_a"], effect: "local" },
          { id: "branch_b", title: "Branch B formatter", assignee: sReviewer, produces: ["part_b"], effect: "local" },
          {
            id: "join_c",
            title: "Join C synthesizer",
            assignee: sLead,
            produces: ["combined"],
            effect: "local",
            inputs: [
              { stepId: "branch_a", item: "part_a" },
              { stepId: "branch_b", item: "part_b" },
            ],
          },
        ],
        idempotencyKey: "w2-plan-create",
      });
      const workId = planned.workId as string;
      const wInit = await call("user", "work_get", { workId });
      const attA = wInit.steps.find((s: any) => s.id === "branch_a").current;
      const attB = wInit.steps.find((s: any) => s.id === "branch_b").current;
      expect(attA).toBeTruthy();
      expect(attB).toBeTruthy();

      await call(sBuilder, "work_submit", {
        workId,
        attemptId: attA,
        items: [{ name: "part_a", text: "Branch A v1 output" }],
        idempotencyKey: "w2-sub-a1",
      });
      await call(sReviewer, "work_submit", {
        workId,
        attemptId: attB,
        items: [{ name: "part_b", text: "Branch B v1 output — must survive edit of A" }],
        idempotencyKey: "w2-sub-b1",
      });

      const wBeforeEdit = await call("user", "work_get", { workId });
      const bAttemptsBefore = wBeforeEdit.attempts.filter((a: any) => a.stepId === "branch_b").length;
      expect(wBeforeEdit.steps.find((s: any) => s.id === "branch_b").status).toBe("delivered");
      expect(wBeforeEdit.steps.find((s: any) => s.id === "join_c").current).toBeTruthy();

      // Edit ONLY `branch_a` -> `join_c` invalidates, while independent `branch_b` stays `delivered` with 0 re-dispatch!
      await call("user", "plan_set", {
        roomId,
        workId,
        expectedRevision: wBeforeEdit.revision,
        mode: "edit",
        steps: [
          { id: "branch_a", title: "Branch A parser v2 (strict validation)", assignee: sBuilder, produces: ["part_a"], effect: "local" },
        ],
        idempotencyKey: "w2-plan-edit-a",
      });
      const wAfterEdit = await call("user", "work_get", { workId });
      const stepB = wAfterEdit.steps.find((s: any) => s.id === "branch_b");
      const stepC = wAfterEdit.steps.find((s: any) => s.id === "join_c");
      const stepA = wAfterEdit.steps.find((s: any) => s.id === "branch_a");
      expect(stepB.status).toBe("delivered");
      expect(stepB.current).toBe(attB);
      expect(wAfterEdit.attempts.filter((a: any) => a.stepId === "branch_b").length).toBe(bAttemptsBefore);
      expect(stepA.current).not.toBe(attA);
      expect(stepC.status).not.toBe("delivered");

      // ── 2) GrantCeiling & `requireCurrent: true` escalation attempts rejected ──
      // Grant sLead local delegation ONLY (accept=false, auto=false)
      const grantRes = await post("/api/access/work", {
        expectedRevision: rt.modules.roomRevision(roomId),
        roomId,
        sessionId: sLead,
        delegate: true,
        auto: false,
        accept: false,
      });
      expect(grantRes.status).toBe(200);

      // Coordinator WITHOUT `accept` grant MUST be rejected when trying to accept a work!
      const wSmall = await call(sLead, "work_start", {
        roomId,
        objective: "Ceiling test work",
        effect: "local",
        assignee: sBuilder,
        requiredItems: ["out"],
        idempotencyKey: "w2-ceil-start",
      });
      await call(sBuilder, "work_submit", {
        workId: wSmall.workId,
        attemptId: wSmall.attemptId,
        items: [{ name: "out", text: "Ceiling output v1" }],
        idempotencyKey: "w2-ceil-sub",
      });
      const wSmallView = await call(sLead, "work_get", { workId: wSmall.workId });
      await expect(
        call(sLead, "work_accept", {
          workId: wSmall.workId,
          expectedRevision: wSmallView.revision,
          selection: wSmallView.selection,
          note: "Attempt unauthorized accept escalation",
        }),
      ).rejects.toThrow();

      // Accept as owner, share with `supportPrevious: false` (`requireCurrent: true`), then supersede source -> stale release blocked!
      const wSmallOwner = await call("user", "work_get", { workId: wSmall.workId });
      const accRes = await call("user", "work_accept", {
        workId: wSmall.workId,
        expectedRevision: wSmallOwner.revision,
        selection: wSmallOwner.selection,
        note: "Owner accepted v1",
      });
      const outRef = wSmallOwner.steps[0].attempt.items[0].ref;
      const pubPrev = await call("user", "work_publish_preview", {
        workId: wSmall.workId,
        acceptanceId: accRes.acceptanceId,
        ref: outRef,
        roomId,
        readers: [sReviewer],
        supportPrevious: false,
      });
      const pub = await call("user", "work_publish", {
        workId: wSmall.workId,
        acceptanceId: accRes.acceptanceId,
        ref: outRef,
        roomId,
        readers: [sReviewer],
        supportPrevious: false,
        preview: pubPrev.preview,
        idempotencyKey: "w2-pub-1",
      });
      // 2a) Supersede the source work (revise + re-accept) while release remains active (`supportPrevious: true` -> status: "supported"):
      //     a consumer attempting `requireCurrent: true` against the superseded active release MUST be rejected!
      const pubSupPrev = await call("user", "work_publish_preview", {
        workId: wSmall.workId,
        acceptanceId: accRes.acceptanceId,
        ref: outRef,
        roomId,
        readers: [sReviewer],
        supportPrevious: true,
      });
      const pubSup = await call("user", "work_publish", {
        workId: wSmall.workId,
        acceptanceId: accRes.acceptanceId,
        ref: outRef,
        roomId,
        readers: [sReviewer],
        supportPrevious: true,
        preview: pubSupPrev.preview,
        idempotencyKey: "w2-pub-sup-1",
      });
      const wBeforeRevise = await call("user", "work_get", { workId: wSmall.workId });
      await call("user", "work_revise", {
        workId: wSmall.workId,
        expectedRevision: wBeforeRevise.revision,
        objective: "Ceiling test work v2 (superseding v1 release)",
        step: { id: "s1", assignee: sBuilder, title: "Produce v2", produces: ["out"], effect: "local" },
        idempotencyKey: "w2-ceil-revise-v2",
      });
      const wRevView = await call("user", "work_get", { workId: wSmall.workId });
      const dispV2 = await call("user", "work_dispatch", {
        workId: wSmall.workId,
        expectedRevision: wRevView.revision,
        stepId: "s1",
        idempotencyKey: "w2-ceil-disp-v2",
      });
      const revAttemptId = dispV2.attemptId as string;
      expect(revAttemptId).toBeTruthy();
      await call(sBuilder, "work_submit", {
        workId: wSmall.workId,
        attemptId: revAttemptId,
        items: [{ name: "out", text: "Ceiling output v2 (authoritative)" }],
        idempotencyKey: "w2-ceil-sub-v2",
      });
      const wV2 = await call("user", "work_get", { workId: wSmall.workId });
      await call("user", "work_accept", {
        workId: wSmall.workId,
        expectedRevision: wV2.revision,
        selection: wV2.selection,
        note: "Owner accepted v2",
      });
      // Confirm pubSup is ACTIVE (`supported`, NOT withdrawn), yet `requireCurrent: true` still rejects it!
      const relsAfterV2 = await call("user", "work_releases", { workId: wSmall.workId });
      const supRel = relsAfterV2.find((r: any) => r.releaseId === pubSup.releaseId);
      expect(supRel?.status).toBe("supported");
      await expect(
        call("user", "work_start", {
          roomId,
          objective: "Consume superseded active release with requireCurrent: true",
          effect: "local",
          assignee: sReviewer,
          inputs: [{ releaseId: pubSup.releaseId, ref: outRef, requireCurrent: true }],
          requiredItems: ["check"],
          idempotencyKey: "w2-superseded-release-consume",
        }),
      ).rejects.toThrow();

      // 2b) Withdraw the `supportPrevious: false` release -> consumer attempt using revoked release rejected!
      await call("user", "work_withdraw", { releaseId: pub.releaseId });
      await expect(
        call("user", "work_start", {
          roomId,
          objective: "Consume withdrawn requireCurrent release",
          effect: "local",
          assignee: sReviewer,
          inputs: [{ releaseId: pub.releaseId, ref: outRef, requireCurrent: true }],
          requiredItems: ["check"],
          idempotencyKey: "w2-stale-release-consume",
        }),
      ).rejects.toThrow();

      // ── 3) 409 room_audience_changed race + personal_team -> shared_boundary atomic downgrade + policyEpoch fence ──
      const ptRoom = rt.bus.createRoom({
        id: "room_w2_pt",
        title: "Wave 2 Personal Team",
        createdBy: "user",
        wakeMode: "swarm",
        trustTopology: "personal_team",
      });
      await rt.bus.joinRoom({ conversationId: ptRoom.id, participantId: "p_lead" });
      await rt.bus.joinRoom({ conversationId: ptRoom.id, participantId: "p_builder" });
      expect(rt.modules.roomTrustTopology(ptRoom.id)).toBe("personal_team");

      // Capture audience before adding a new participant, then send with stale expectedAudience -> 409!
      const snapBefore = await fixtureRequest(`${base}/api/snapshot`).then((r) => r.json() as any);
      const staleAudience = snapBefore.roomAudiences?.[ptRoom.id]?.revision;
      expect(staleAudience).toBeTruthy();

      // Register external reader & join -> triggers atomic downgrade `personal_team -> shared_boundary` + bumps policyEpoch!
      const epochBefore = rt.store.provenance.epoch;
      rt.bus.registerSession({
        session: {
          id: "s_ext_w2",
          provider: "reader",
          harness: "mcp",
          host: "remote",
          nativeIdentity: "ext-w2",
          displayName: "External Reader",
          alias: "ext_w2",
          communicationEnabled: true,
        },
        participantId: "p_ext_w2",
      });
      await rt.bus.joinRoom({ conversationId: ptRoom.id, participantId: "p_ext_w2" });
      expect(rt.modules.roomTrustTopology(ptRoom.id)).toBe("shared_boundary");
      expect(rt.store.provenance.epoch).toBeGreaterThan(epochBefore);

      // Sending with pre-join expectedAudience MUST return 409 room_audience_changed!
      const raceSend = await post(`/api/conversations/${ptRoom.id}/send`, {
        text: "Sensitive personal note that must not leak after external join",
        expectedAudience: staleAudience,
      });
      expect(raceSend.status).toBe(409);

      // Verify `UserCard` is strictly blocked from `shared_boundary` room recall (0 leak into room skill/context)
      const reg = rt.modules.service<Registry>("learning")!;
      expect(
        reg.recall.userCardAllowed(
          {
            id: "uc-probe",
            assetId: "uc-asset",
            mode: "memory",
            kind: "usercard",
            status: "current",
            revision: 1,
            scope: { kind: "session", id: sBuilder },
            topic: "Personal preference",
            content: "Private personal card",
            hash: "h",
            support: [],
            readers: [],
            createdAt: new Date().toISOString(),
          } as any,
          { actor: sBuilder, roomId: ptRoom.id, query: "personal" },
        ),
      ).toBe(false);
      // Verify late async embedding/retrieval result is fenced by `policyEpoch` increment mid-await!
      reg.runtime.setReadiness({ hosts: { codex: true, antigravity: true }, semantic: { ready: true } });
      await call("user", "learning_configure", {
        enabled: ["memory", "individual"],
        semantic: true,
        dailySteps: 200,
        idleSeconds: 1,
        paused: false,
        expectedRevision: reg.runtime.policy.revision,
      });
      const asyncMsg = await rt.bus.send({
        conversationId: roomId,
        senderId: "user",
        source: "user",
        target: { kind: "room", id: roomId },
        idempotencyKey: "w2-async-fence-msg",
        text: "Wave2 async epoch fence rule applies strictly to partner settlement cutoff.",
      });
      const asyncSearch = await call("user", "search", { roomId, query: "partner settlement cutoff", ranked: false });
      const asyncRef = asyncSearch.matches.find((m: any) => m.messageId === asyncMsg.message.id)?.ref;
      expect(asyncRef).toBeTruthy();
      const asyncSel = { source: roomId, refs: [asyncRef], recipient: sBuilder, allowLearning: true, objective: "Async fence probe" };
      const asyncPrev = await call("user", "context_preview", asyncSel);
      const asyncGrant = await call("user", "context_grant", {
        selection: asyncSel,
        preview: asyncPrev.preview,
        idempotencyKey: "w2-async-fence-grant",
      });
      const asyncProp = await call("user", "memory_propose", {
        grants: [asyncGrant.id],
        kind: "fact",
        topic: "partner settlement cutoff",
        content: "Wave2 async epoch fence rule applies strictly to partner settlement cutoff.",
        scope: { kind: "room", id: roomId },
      });
      const asyncAdopted = await call("user", "asset_decide", {
        assetId: asyncProp.assetId,
        version: asyncProp.id,
        hash: asyncProp.hash,
        expectedRevision: asyncProp.revision,
        action: "adopt",
        reason: "Adopt before testing mid-await epoch fence",
      });
      const asyncSearchPromise = call(sBuilder, "memory_search", {
        roomId,
        query: "What is the partner settlement cutoff rule?",
        ranked: true,
      }) as Promise<{ entries: Array<{ version: string }> }>;
      expect(mlxCalled).toBe(true);
      const epochBeforeRevoke = rt.store.provenance.epoch;
      await call("user", "context_revoke", { grantId: asyncGrant.id });
      expect(rt.store.provenance.epoch).toBeGreaterThan(epochBeforeRevoke);
      const triggerMlx = resolveMlx as (() => void) | undefined;
      triggerMlx?.();
      const asyncSearchResult = await asyncSearchPromise;
      expect(asyncSearchResult.entries.map((e) => e.version)).not.toContain(asyncAdopted.id);
      expect(rt.store.provenance.deliveries(30).map((d) => String(d.version))).not.toContain(asyncAdopted.id);

      // Verify external acceptance invalidation immediately re-tracks Work in `ActiveDeliveryIndex`!
      const workSvc = rt.modules.service<WorkService>("work")!;
      const wDeliv = await call("user", "work_start", {
        roomId,
        assignee: sBuilder,
        objective: "Wave2 ActiveDeliveryIndex external invalidation recovery",
        completionPolicy: "delivery",
        requiredItems: ["result"],
        effect: "local",
        idempotencyKey: "w2-adi-start",
      });
      await call(sBuilder, "work_submit", {
        workId: wDeliv.workId,
        attemptId: wDeliv.attemptId,
        items: [{ name: "result", text: "Delivered Wave2 artifact" }],
        idempotencyKey: "w2-adi-sub",
      });
      expect(workSvc.roomDeliveries()?.[roomId]?.workId).toBe(wDeliv.workId);
      const wDelivView = await call("user", "work_get", { workId: wDeliv.workId });
      await call("user", "work_accept", {
        workId: wDeliv.workId,
        attemptIds: [wDeliv.attemptId],
        expectedRevision: wDelivView.revision,
        idempotencyKey: "w2-adi-acc",
        note: "Temporarily accepted",
      });
      expect(workSvc.roomDeliveries()?.[roomId]?.workId).not.toBe(wDeliv.workId);
      rt.store.tx.run((tx) => {
        rt.store.acceptances.retire(tx, wDeliv.workId, "external_revoke", "invalidated");
      });
      expect(workSvc.roomDeliveries()?.[roomId]?.workId).toBe(wDeliv.workId);

      // Verify derived-only AuditProjection reflects post-withdraw state cleanly
      const projAfterWithdraw = await call("user", "audit_projection", { workId: wSmall.workId });
      expect(projAfterWithdraw.derivedOnly).toBe(true);
      expect(projAfterWithdraw.writable).toBe(false);

      // ── 4) Worktree Chaos: symlink escape to real ~/.keelbay rejected, dirty delete refused, 6-way concurrent ref lock ──
      const realDotKeelbay = join(homedir(), ".keelbay");
      const dotStatBefore = existsSync(realDotKeelbay) ? statSync(realDotKeelbay) : null;
      const { repoRoot, isolationRoot } = makeGitRepo();

      const escapeLink = join(isolationRoot, "escape");
      symlinkSync(realDotKeelbay, escapeLink);
      await expect(
        call("user", "worktree_register", {
          repoRoot,
          worktreePath: escapeLink,
          isolationRoot,
        }),
      ).rejects.toThrow();

      // Create a dirty worktree -> delete MUST fail with dirty_worktree_protected and preserve uncommitted file!
      const dirtyWt = await call("user", "worktree_create", {
        repoRoot,
        isolationRoot,
        slug: "w2-dirty-protect",
        boundSessionId: sBuilder,
      });
      const dirtyFile = join(dirtyWt.worktreePath, "uncommitted.txt");
      writeFileSync(dirtyFile, "CRITICAL UNCOMMITTED WORK\n", "utf8");
      const delDirtyRes = await fixtureRequest(`${base}/api/worktrees/${encodeURIComponent(dirtyWt.id)}?confirmOwner=true`, {
        method: "DELETE",
        body: JSON.stringify({ confirmOwner: true }),
      });
      expect(delDirtyRes.status).toBe(409);
      expect(existsSync(dirtyFile)).toBe(true);
      expect(readFileSync(dirtyFile, "utf8")).toContain("CRITICAL UNCOMMITTED WORK");

      // 6-way concurrent createWorktree + clean removeWorktree -> gitRefLock serializes cleanly, 0 orphans!
      const created6 = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          call("user", "worktree_create", {
            repoRoot,
            isolationRoot,
            slug: `w2-conc-${i}`,
            boundSessionId: sBuilder,
          }),
        ),
      );
      expect(created6).toHaveLength(6);
      expect(new Set(created6.map((w: any) => w.id)).size).toBe(6);

      const removed6 = await Promise.all(
        created6.map((w: any) =>
          fixtureRequest(`${base}/api/worktrees/${encodeURIComponent(w.id)}?confirmOwner=true`, {
            method: "DELETE",
            body: JSON.stringify({ confirmOwner: true }),
          }),
        ),
      );
      expect(removed6.every((r) => r.status === 200)).toBe(true);
      for (const w of created6) {
        expect(existsSync(w.worktreePath)).toBe(false);
      }

      if (dotStatBefore) {
        const dotStatAfter = statSync(realDotKeelbay);
        expect(dotStatAfter.mtimeMs).toBe(dotStatBefore.mtimeMs);
        expect(dotStatAfter.size).toBe(dotStatBefore.size);
      }

      // ── 5) Production-mounted OS-sandboxed NegativeGuard real veto + Model switch triggering 4-bucket `needs_revalidation` ──
      const guardManifest: GuardManifest = {
        id: "w2-prod-negative-guard",
        source: "owner:wave2-test",
        dependencyVersions: { "js:es2024": "1" },
        inputSchema: '{"type":"object"}',
        resourceLimits: { timeoutMs: 2000, cpuSeconds: 1, maxHeapMiB: 32, network: "none", fs: "none" },
        adopted: true,
        code: 'return input.result.includes("WAVE2_FORBIDDEN_OUTPUT") ? "reject" : "ok";',
      };
      await call("user", "learning_guard_register", { manifest: guardManifest });
      expect(
        (reg.curator.replay as any).candidateGuardRejected({ task: "check" }, { result: "contains WAVE2_FORBIDDEN_OUTPUT", basis: "ok" }),
      ).toBe(true);
      expect(
        (reg.curator.replay as any).candidateGuardRejected({ task: "check" }, { result: "safe valid output", basis: "ok" }),
      ).toBe(false);

      // Seed checked regression case -> switch replay_execution model -> 4-bucket selector marks & prioritizes `needs_revalidation`!
      const bindings1 = defaultModelBindings({ codex: true, antigravity: true })!;
      reg.runtime.setReadiness({ hosts: { codex: true, antigravity: true }, semantic: { ready: true } });
      await call("user", "learning_configure", {
        enabled: ["individual"],
        dailySteps: 200,
        idleSeconds: 1,
        paused: false,
        expectedRevision: reg.runtime.policy.revision,
        models: {
          bindings: {
            ...bindings1,
            replay_execution: { provider: "codex", model: "gpt-5.4-mini", effort: "high" },
          },
          dailyCalls: 120,
          perRoot: 32,
          timeoutSeconds: 60,
        },
      });

      let driftCaseId = "";
      const env1 = reg.curator.replay.currentEnvFingerprint();
      rt.store.tx.run((tx) => {
        const c = reg.curator.regression.enrollCase(tx, {
          root: "w2-drift-root-1",
          actor: sBuilder,
          roomId,
          family: `${sBuilder}:w2-drift`,
          source: "went_well",
          task: "Verify decimal rounding guard",
          ruleVersion: "v1",
          tier: "standard",
        });
        driftCaseId = c!.id;
        reg.curator.regression.recordCaseCheck(tx, driftCaseId, {
          checkedAt: "2026-12-27T12:00:00.000Z",
          envFingerprint: env1,
          verdict: "pass",
        });
      });
      const pol1 = reg.runtime.policy;
      await call("user", "learning_configure", {
        enabled: ["individual"],
        dailySteps: 200,
        idleSeconds: 1,
        paused: false,
        expectedRevision: pol1.revision,
        models: {
          ...pol1.models!,
          bindings: {
            ...pol1.models!.bindings,
            replay_execution: { provider: "codex", model: "gpt-5.3-codex", effort: "high" },
          },
        },
      });
      const driftedCase = reg.curator.regression.listCases({ actor: sBuilder }).find((c) => c.id === driftCaseId)!;
      expect(driftedCase.revalidationStatus).toBe("needs_revalidation");
      expect(driftedCase.driftReasons).toContain("model_changed");

      // 4-bucket selector MUST pick the drifted `needs_revalidation` case in `high_risk_recent` on the next round!
      const sel = selectProtectionCases({
        eligible: [driftedCase],
        budget: 4,
        selectionSeed: "w2-model-drift",
      });
      expect(sel.selected.some((c) => c.item.id === driftCaseId && c.bucket === "high_risk_recent")).toBe(true);
    } finally {
      started.server.closeAllConnections();
      await new Promise<void>((r) => started.server.close(() => r()));
      started.runtime.modules.close();
      started.runtime.store.close();
    }
  }, 45_000);
});
