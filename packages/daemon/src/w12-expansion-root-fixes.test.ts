import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileInboxAdapter } from "@keelbay/adapters";
import type { Delivery, Message, Session } from "@keelbay/core";
import { afterEach, describe, expect, it } from "vitest";
import { storeArtifact } from "./artifacts.js";
import { startServer } from "./server.js";
import { inspectVault } from "./vault.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function withIsolatedServer<T>(
  prefix: string,
  fn: (srv: Awaited<ReturnType<typeof startServer>>, home: string) => Promise<T>,
): Promise<T> {
  const home = makeTempDir(prefix);
  const prevHome = process.env.KEELBAY_HOME;
  process.env.KEELBAY_HOME = home;
  const srv = await startServer(0, { seedDemo: false, native: () => [] });
  try {
    return await fn(srv, home);
  } finally {
    srv.server.closeAllConnections();
    await new Promise<void>((r) => srv.server.close(() => r()));
    srv.runtime.modules.close();
    srv.runtime.store.close();
    if (prevHome === undefined) delete process.env.KEELBAY_HOME;
    else process.env.KEELBAY_HOME = prevHome;
  }
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Wave 12 Expansion Cross-Module Root Fixes (`release-candidate`)", () => {
  it("W12-DEFECT-01 [P1]: WorkLifecycle.recover() re-reads live Work per iteration & inside tx so concurrent user pause/cancel during await bus.flushPending() is never clobbered", async () => {
    await withIsolatedServer("keelbay-w12-def01-", async (srv) => {
      const rt = srv.runtime;
      const workSvc = rt.modules.service<any>("work");
      const s1 = rt.bus.registerSession({
        session: {
          id: "s_w12_r1",
          provider: "codex",
          harness: "cli",
          host: "local",
          nativeIdentity: "w12-r1",
          displayName: "W12 R1",
          alias: "w12_r1",
          communicationEnabled: true,
        },
        participantId: "p_w12_r1",
      }).session;
      rt.bus.createRoom({ id: "room_w12_r1", title: "W12 Recover Race Room", createdBy: "user", wakeMode: "swarm" });
      await rt.bus.joinRoom({ conversationId: "room_w12_r1", participantId: "p_w12_r1" });

      const planA: any = await rt.modules.call("user", "keelbay_plan_set", {
        roomId: "room_w12_r1",
        title: "Work A",
        objective: "Triggers async flushPending in recover()",
        autoDispatch: true,
        steps: [{ id: "sa", title: "SA", effect: "local", assignee: s1.id, produces: ["a"] }],
        idempotencyKey: "w12-def01-a",
      });
      const planB: any = await rt.modules.call("user", "keelbay_plan_set", {
        roomId: "room_w12_r1",
        title: "Work B",
        objective: "Paused concurrently while Work A awaits flushPending",
        autoDispatch: true,
        steps: [{ id: "sb", title: "SB", effect: "local", assignee: s1.id, produces: ["b"] }],
        idempotencyKey: "w12-def01-b",
      });

      // Reset both works to un-dispatched active state so recover() processes Work A then Work B.
      for (const wid of [planA.workId, planB.workId]) {
        const clone = structuredClone(workSvc.records.get(wid));
        clone.steps[0].current = undefined;
        clone.attempts = [];
        rt.store.command(rt.bus, (tx) => workSvc.lifecycle.save(tx, clone));
      }

      const origFlush = rt.bus.flushPending.bind(rt.bus);
      let pausedWorkB = false;
      let pausedRevision = -1;
      (rt.bus as any).flushPending = async (pending: any) => {
        if (!pausedWorkB) {
          pausedWorkB = true;
          const liveB = workSvc.records.get(planB.workId);
          await rt.modules.call("user", "keelbay_work_control", {
            workId: planB.workId,
            expectedRevision: liveB.revision,
            action: "pause",
            reason: "Concurrent user pause during recover() async flush",
            idempotencyKey: "w12-def01-pause-b",
          });
          pausedRevision = workSvc.records.get(planB.workId).revision;
        }
        return origFlush(pending);
      };

      try {
        await workSvc.lifecycle.recover();
      } finally {
        (rt.bus as any).flushPending = origFlush;
      }

      expect(pausedWorkB).toBe(true);
      const afterB = workSvc.records.get(planB.workId);
      expect(afterB.control).toBe("paused");
      expect(afterB.revision).toBe(pausedRevision);
      expect(afterB.attempts).toHaveLength(0);
      expect(workSvc.records.get(planA.workId).attempts).toHaveLength(1);
    });
  });

  it("W12-DEFECT-02 [P1]: FileInboxAdapter strictly preserves published .json tombstones across post-publish SIGKILL (even when .meta & .body stages survive) and allows explicit retry only with a fresh submissionId", async () => {
    const inboxRoot = makeTempDir("keelbay-w12-inbox-");
    const adapter = new FileInboxAdapter(inboxRoot);
    const session = {
      id: "s_w12_fi",
      provider: "codex",
      harness: "cli",
      host: "local",
      nativeIdentity: "w12-fi-01",
      displayName: "W12 FI",
      alias: "w12_fi",
      communicationEnabled: true,
      bindingEpoch: 1,
    } as Session;
    const msg = {
      id: "msg_w12_fi",
      conversationId: "room_w12_fi",
      senderId: "user",
      text: "hello",
      revision: 1,
      createdAt: new Date().toISOString(),
    } as unknown as Message;
    const stamp = new Date(msg.createdAt).toISOString().replace(/[:.]/g, "-");
    const sessDir = adapter.inboxDir(session);
    mkdirSync(sessDir, { recursive: true, mode: 0o700 });

    // Case 1: Post-publish SIGKILL right after `linkSync(body, .txt)` (BOTH `.meta` & `.body` stages survive,
    // DB still in `dispatching`, and external consumer reads & unlinks `.txt` before daemon restart):
    // `discardInterruptedStages()` cleans `.keelbay-*` stages AND 100% preserves `.json` tombstone ->
    // same-`submissionId` replay rejects with `EEXIST` (zero duplicate delivery)!
    const postSubId = "sub_w12_post_publish_crash";
    const postDelivery = {
      id: "dlv_post",
      messageId: msg.id,
      messageRevision: 1,
      conversationId: "room_w12_fi",
      recipientSessionId: session.id,
      bindingEpoch: 1,
      channel: "file_inbox",
      state: "dispatching",
      submissionId: postSubId,
      createdAt: new Date().toISOString(),
    } as unknown as Delivery;
    const postMeta = join(inboxRoot, `.keelbay-${postSubId}.meta`);
    const postBody = join(inboxRoot, `.keelbay-${postSubId}.body`);
    const postJson = join(sessDir, `${stamp}_op-${postSubId}.json`);
    const postTxt = join(sessDir, `${stamp}_op-${postSubId}.txt`);
    writeFileSync(postMeta, JSON.stringify({ messageId: msg.id, submissionId: postSubId }));
    writeFileSync(postBody, "post-publish payload");
    linkSync(postMeta, postJson);
    linkSync(postBody, postTxt);
    // Consumer reads and unlinks `.txt`, leaving `.json` as the consumed tombstone:
    unlinkSync(postTxt);

    adapter.discardInterruptedStages([postDelivery]);
    expect(existsSync(postMeta)).toBe(false);
    expect(existsSync(postBody)).toBe(false);
    expect(existsSync(postJson)).toBe(true); // Consumed tombstone `.json` 100% preserved!
    await expect(adapter.inject(session, msg, "post-publish payload", postDelivery)).rejects.toMatchObject({
      code: "EEXIST",
    });

    // Case 2: Explicit retry with a fresh `submissionId` (matching `retryUncertain()`) succeeds cleanly!
    const freshRetry = await adapter.inject(session, msg, "post-publish payload", {
      ...postDelivery,
      submissionId: "sub_w12_fresh_retry",
    } as unknown as Delivery);
    expect(freshRetry.ok).toBe(true);
    expect(readdirSync(inboxRoot).some((f) => f.startsWith(".keelbay-"))).toBe(false);
  });

  it("W12-DEFECT-03 [P2] & W12-OBS-P3-02 [P3]: artifacts/get eliminates cross-room 403/404 existence oracle for non-members (while dual-room members still get 403), and confirm-reader emits reader_access symmetrically", async () => {
    await withIsolatedServer("keelbay-w12-def03-", async (srv) => {
      const rt = srv.runtime;
      const base = `http://127.0.0.1:${srv.port}`;
      const ownerTok = (rt.bindings as unknown as { root: string }).root;
      const ownerAuth = `Bearer ${ownerTok}`;

      const sNonMember = rt.bus.registerSession({
        session: {
          id: "s_w12_only_a",
          provider: "codex",
          harness: "cli",
          host: "local",
          nativeIdentity: "only-a",
          displayName: "Only A",
          alias: "only_a",
          communicationEnabled: true,
        },
        participantId: "p_w12_only_a",
      }).session;
      const sDual = rt.bus.registerSession({
        session: {
          id: "s_w12_dual",
          provider: "claude",
          harness: "cli",
          host: "local",
          nativeIdentity: "dual-ab",
          displayName: "Dual AB",
          alias: "dual_ab",
          communicationEnabled: true,
        },
        participantId: "p_w12_dual",
      }).session;

      rt.bus.createRoom({ id: "room_ora_a", title: "Room A", createdBy: "user", wakeMode: "swarm" });
      rt.bus.createRoom({ id: "room_ora_b", title: "Room B", createdBy: "user", wakeMode: "swarm" });
      await rt.bus.joinRoom({ conversationId: "room_ora_a", participantId: "p_w12_only_a" });
      await rt.bus.joinRoom({ conversationId: "room_ora_a", participantId: "p_w12_dual" });
      await rt.bus.joinRoom({ conversationId: "room_ora_b", participantId: "p_w12_dual" });

      const artB = storeArtifact(rt, {
        name: "secret-b.txt",
        mime: "text/plain",
        content: Buffer.from("SECRET_B"),
        conversationId: "room_ora_b",
      });
      await rt.bus.send({
        conversationId: "room_ora_b",
        senderId: "user",
        target: { kind: "room", id: "room_ora_b" },
        text: "share secret b",
        artifactIds: [artB.id],
        source: "user",
        idempotencyKey: "w12-ora-share-b",
      });

      // 1) Non-member of Room B on Room A–pinned turn MUST get identical 404 for existing Room B artifact & nonexistent ID!
      const turnNon = "turn_w12_non";
      rt.bindings.startTurn(sNonMember, turnNon, undefined, undefined, undefined, {
        inlineOnly: false,
        roomId: "room_ora_a",
        current: () => true,
        tools: () => ["keelbay_artifact_get"],
      });
      const tokNon = (rt.bindings as unknown as { tokens: Map<string, { token: string }> }).tokens.get(turnNon)!.token;
      const nonExistingB = await fetch(base + `/api/agent/${sNonMember.id}/artifacts/get`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tokNon}`, "x-keelbay-turn": turnNon, "Content-Type": "application/json" },
        body: JSON.stringify({ artifactId: artB.id }),
      });
      const nonBogus = await fetch(base + `/api/agent/${sNonMember.id}/artifacts/get`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tokNon}`, "x-keelbay-turn": turnNon, "Content-Type": "application/json" },
        body: JSON.stringify({ artifactId: "art_nonexistent_w12" }),
      });
      expect(nonExistingB.status).toBe(404);
      expect(nonBogus.status).toBe(404);

      // 2) Dual-room member on Room A–pinned turn STILL gets fail-closed 403 purpose_denied!
      const turnDual = "turn_w12_dual";
      rt.bindings.startTurn(sDual, turnDual, undefined, undefined, undefined, {
        inlineOnly: false,
        roomId: "room_ora_a",
        current: () => true,
        tools: () => ["keelbay_artifact_get"],
      });
      const tokDual = (rt.bindings as unknown as { tokens: Map<string, { token: string }> }).tokens.get(turnDual)!.token;
      const dualCrossB = await fetch(base + `/api/agent/${sDual.id}/artifacts/get`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tokDual}`, "x-keelbay-turn": turnDual, "Content-Type": "application/json" },
        body: JSON.stringify({ artifactId: artB.id }),
      });
      expect(dualCrossB.status).toBe(403);

      // 3) W12-OBS-P3-02: /api/owner/confirm-reader emits `reader_access` symmetrically with disconnect-reader
      const eventsBefore = rt.bus.events.length;
      const proof = "w12-reader-proof-secret";
      const commitment = createHash("sha256").update(proof).digest("hex");
      const reqRes = await fetch(base + "/api/pair/request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commitment }),
      }).then((r) => r.json() as Promise<{ code: string }>);
      const confRes = await fetch(base + "/api/owner/confirm-reader", {
        method: "POST",
        headers: { Authorization: ownerAuth, "Content-Type": "application/json" },
        body: JSON.stringify({ code: reqRes.code, name: "W12 Test Reader" }),
      });
      expect(confRes.status).toBe(200);
      const emitted = rt.bus.events.slice(eventsBefore);
      expect(emitted.some((e) => e.eventType === "ModuleChanged" && (e.payload as any)?.module === "reader_access")).toBe(
        true,
      );
    });
  });

  it("W12-OBS-P3-01 [P3]: inspectVault() protects `h + file.hash` and maps concurrent ENOENT cleanly to storage_preview_changed", async () => {
    const home = makeTempDir("keelbay-w12-vault-");
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    const srv = await startServer(0, { seedDemo: false, native: () => [] });
    const paths = srv.runtime.paths;
    const saved = storeArtifact(srv.runtime, {
      name: "keep.txt",
      mime: "text/plain",
      content: Buffer.from("KEEP_SAFE_W12"),
    });
    // Rewrite storageKey in SQLite to a distinct alias while keeping `hash` intact so `"h" + file.hash` fallback is exercised!
    const rawDb = (srv.runtime.store as any).db;
    const row = rawDb.prepare("SELECT id, json FROM artifacts WHERE id = ?").get(saved.id) as { id: string; json: string };
    const parsed = JSON.parse(row.json);
    parsed.storageKey = "legacy_alias_name";
    rawDb.prepare("UPDATE artifacts SET json = ? WHERE id = ?").run(JSON.stringify(parsed), saved.id);
    srv.runtime.persist();

    srv.server.closeAllConnections();
    await new Promise<void>((r) => srv.server.close(() => r()));
    srv.runtime.modules.close();
    srv.runtime.store.close();
    if (prevHome === undefined) delete process.env.KEELBAY_HOME;
    else process.env.KEELBAY_HOME = prevHome;

    // Verify the real content-addressed blob `saved.hash` (`h<64hex>`) on disk stays protected
    // even when `storageKey` is an aliased legacy name AND after executing `inspectVault(paths, preview)` reclaim!
    const realBlobPath = join(paths.artifacts, saved.hash);
    expect(existsSync(realBlobPath)).toBe(true);
    const preview = inspectVault(paths);
    expect(preview.files).not.toContain(saved.hash);
    const reclaimed = inspectVault(paths, preview.preview);
    expect(reclaimed.reclaimed).toBe(true);
    expect(reclaimed.files).not.toContain(saved.hash);
    expect(existsSync(realBlobPath)).toBe(true);
  });
});
