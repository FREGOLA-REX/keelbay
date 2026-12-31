import { createHash } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { Delivery, Message, Session } from "@keelbay/core";
import { FileInboxAdapter } from "@keelbay/adapters";
import { afterEach, describe, expect, it } from "vitest";
import { startServer } from "./server.js";
import { currentQuestion } from "./modules/work-clarification.js";
import { renderAuditProjectionMarkdown } from "./modules/audit-projection.js";

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(p));
    else if (ent.isFile()) out.push(p);
  }
  return out;
}

async function withIsolatedRuntime<T>(
  prefix: string,
  fn: (rt: Awaited<ReturnType<typeof startServer>>["runtime"], home: string) => Promise<T>,
): Promise<T> {
  const home = makeTempDir(prefix);
  const prevHome = process.env.KEELBAY_HOME;
  process.env.KEELBAY_HOME = home;
  const srv = await startServer(0, { seedDemo: false, native: () => [] });
  try {
    return await fn(srv.runtime, home);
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

describe("Wave 10 Expansion Root Fixes (`release-candidate`)", () => {
  it("W10-DEFECT-07 [P1]: Bindings.otherReader counts confirmed pending challenges and permanently revokes existing mayResume (with rollback safety)", async () => {
    await withIsolatedRuntime("keelbay-w10-def07-", async (rt) => {
      const s1 = rt.bus.registerSession({
        session: {
          id: "s_r1",
          provider: "codex",
          harness: "cli",
          host: "local",
          nativeIdentity: "r1",
          displayName: "R1",
          alias: "r1",
          communicationEnabled: true,
        },
        participantId: "p_r1",
      }).session;

      const proofA = "proof-a-w10";
      const proofB = "proof-b-w10";
      const proofC = "proof-c-w10";
      const sha = (s: string) => createHash("sha256").update(s).digest("hex");

      // Case 1: Two challenges confirmed concurrently -> A redeems while B is still pending -> A MUST NOT get mayResume!
      const chA = rt.bindings.challenge(sha(proofA));
      const chB = rt.bindings.challenge(sha(proofB));
      rt.store.command(rt.bus, (tx) => {
        rt.bindings.confirm(tx, chA.code, () => ({ sessionId: s1.id, epoch: s1.bindingEpoch ?? 1 }));
        rt.bindings.confirm(tx, chB.code, () => ({ sessionId: s1.id, epoch: s1.bindingEpoch ?? 1 }));
      });
      const redA = rt.bindings.redeem(chA.code, proofA) as { state: string; token: string };
      expect(redA.state).toBe("paired");
      expect(rt.bindings.reader(s1.id, `Bearer ${redA.token}`)?.mayResume).toBe(false);

      const redB = rt.bindings.redeem(chB.code, proofB) as { state: string; token: string };
      expect(redB.state).toBe("paired");
      expect(rt.bindings.reader(s1.id, `Bearer ${redB.token}`)?.mayResume).toBe(false);
      // Expire B -> A MUST STILL NOT re-escalate to mayResume=true!
      const readersMap = (rt.bindings as unknown as { readers: Map<string, { expiresAt: number }> }).readers;
      readersMap.get(redB.token)!.expiresAt = Date.now() - 1000;
      expect(rt.bindings.reader(s1.id, `Bearer ${redA.token}`)?.mayResume).toBe(false);

      // Disconnect all -> single reader C pairs alone -> gets mayResume=true.
      rt.bindings.disconnect(s1.id);
      const chC = rt.bindings.challenge(sha(proofC));
      rt.store.command(rt.bus, (tx) => {
        rt.bindings.confirm(tx, chC.code, () => ({ sessionId: s1.id, epoch: s1.bindingEpoch ?? 1 }));
      });
      const redC = rt.bindings.redeem(chC.code, proofC) as { state: string; token: string };
      expect(rt.bindings.reader(s1.id, `Bearer ${redC.token}`)?.mayResume).toBe(true);

      // Rolled-back confirm for D must restore C.mayResume=true; committed confirm permanently clears C.mayResume=false!
      const chD = rt.bindings.challenge(sha("proof-d-w10"));
      expect(() =>
        rt.store.command(rt.bus, (tx) => {
          rt.bindings.confirm(tx, chD.code, () => ({ sessionId: s1.id, epoch: s1.bindingEpoch ?? 1 }));
          throw new Error("simulated_tx_abort");
        }),
      ).toThrow("simulated_tx_abort");
      expect(rt.bindings.reader(s1.id, `Bearer ${redC.token}`)?.mayResume).toBe(true);

      rt.store.command(rt.bus, (tx) => {
        rt.bindings.confirm(tx, chD.code, () => ({ sessionId: s1.id, epoch: s1.bindingEpoch ?? 1 }));
      });
      expect(rt.bindings.reader(s1.id, `Bearer ${redC.token}`)?.mayResume).toBe(false);
      // Even after pending challenge D expires without redemption, C stays permanently mayResume=false!
      const chMap = (rt.bindings as unknown as { challenges: Map<string, { expiresAt: number }> }).challenges;
      chMap.get(chD.code)!.expiresAt = Date.now() - 1000;
      expect(rt.bindings.reader(s1.id, `Bearer ${redC.token}`)?.mayResume).toBe(false);
    });
  });

  it("W10-DEFECT-08 & W10-DEFECT-09 [P2]: Bindings isolates revocation faults, rejects blank turnIds, guards pairing after close, and revokes non-inbox standing tokens", async () => {
    await withIsolatedRuntime("keelbay-w10-def0809-", async (rt) => {
      const s1 = rt.bus.registerSession({
        session: {
          id: "s_id89",
          provider: "codex",
          harness: "cli",
          host: "local",
          nativeIdentity: "id89",
          displayName: "ID89",
          alias: "id89",
          communicationEnabled: true,
        },
        participantId: "p_id89",
      }).session;

      // W10-DEFECT-08: Throwing revoke listener MUST NOT abort subsequent listeners or cookie-clear header!
      let secondCalled = false;
      rt.bindings.onRevokeBrowserSessions(() => {
        throw new Error("listener_fault");
      });
      rt.bindings.onRevokeBrowserSessions(() => {
        secondCalled = true;
      });
      const clearHeader = rt.bindings.revokeBrowserSessions();
      expect(secondCalled).toBe(true);
      expect(clearHeader).toContain("Max-Age=0");

      // W10-DEFECT-08: Replacing credential path with a directory (EISDIR on rmSync) MUST NOT abort revokeTurns loop!
      rt.bindings.startTurn(s1, "turn_a");
      rt.bindings.startTurn(s1, "turn_b");
      const tokensMap = (rt.bindings as unknown as { tokens: Map<string, { path: string; token: string }> }).tokens;
      const turnAPath = tokensMap.get("turn_a")!.path;
      const turnBToken = tokensMap.get("turn_b")!.token;
      rmSync(turnAPath, { force: true });
      mkdirSync(turnAPath);
      expect(() => rt.bindings.revokeTurns(s1.id)).not.toThrow();
      expect(rt.bindings.accepts(s1.id, `Bearer ${turnBToken}`, "turn_b")).toBe(false);
      rmSync(turnAPath, { recursive: true, force: true });

      // W10-DEFECT-09: Empty or whitespace turnId rejected fail-closed!
      expect(() => rt.bindings.startTurn(s1, "")).toThrow("invalid_turn_id");
      expect(() => rt.bindings.startTurn(s1, "   ")).toThrow("invalid_turn_id");

      // W10-DEFECT-09: Standing FileInbox credential revoked on refresh() if session switches off FileInbox
      rt.bindings.refresh();
      expect(tokensMap.has(s1.id)).toBe(true);
      s1.adapterId = "codex-native";
      rt.bindings.refresh();
      expect(tokensMap.has(s1.id)).toBe(false);

      // W10-DEFECT-09: challenge()/confirm()/redeem()/connectedTools()/toolGuard() fail closed after close()!
      const validCommit = createHash("sha256").update("p").digest("hex");
      rt.bindings.close();
      expect(() => rt.bindings.challenge(validCommit)).toThrow("pairing_unavailable");
      expect(rt.bindings.connectedTools("turn_a")).toEqual([]);
      expect(rt.bindings.toolGuard("turn_a", "keelbay_work_submit", {})).toBeUndefined();
    });
  });

  it("W10-DEFECT-10 [P1] & W10-DEFECT-11/12 [P2]: FileInboxAdapter cleans SIGKILL orphan .json & stages on startup, rejects pid-0/overflow, and hardens symlink checks", async () => {
    const inboxRoot = makeTempDir("keelbay-w10-inbox-");
    const adapter = new FileInboxAdapter(inboxRoot);
    const session = {
      id: "s_inb",
      provider: "codex",
      harness: "cli",
      host: "local",
      nativeIdentity: "inbox-sigkill",
      displayName: "Inbox",
      alias: "inb",
      communicationEnabled: true,
      bindingEpoch: 1,
    } as Session;
    const msg = {
      id: "msg_sigkill_1",
      conversationId: "room_1",
      senderId: "user",
      text: "hello",
      revision: 1,
      createdAt: new Date().toISOString(),
    } as unknown as Message;
    const delivery = {
      id: "dlv_sigkill_1",
      messageId: msg.id,
      messageRevision: 1,
      conversationId: "room_1",
      recipientSessionId: session.id,
      bindingEpoch: 1,
      channel: "file_inbox",
      state: "uncertain",
      submissionId: "sub_sigkill_1",
      createdAt: new Date().toISOString(),
    } as unknown as Delivery;

    // 1A) W12-DEFECT-02 + POSIX at-most-once invariant ("Never remove a published pathname"):
    //     Even when `.keelbay-<id>.meta` & `.keelbay-<id>.body` survive a post-publish SIGKILL and a consumer
    //     already consumed/unlinked `.txt`, startup `discardInterruptedStages()` cleans ALL `.keelbay-*` stage
    //     files (delivery-scoped + anonymous) while 100% PRESERVING `*_op-<id>.json` as a duplicate-prevention
    //     tombstone (`EEXIST` on same-submissionId replay); an explicit retry with a NEW submissionId succeeds!
    const stamp = new Date(msg.createdAt).toISOString().replace(/[:.]/g, "-");
    const sessDir = adapter.inboxDir(session);
    mkdirSync(sessDir, { recursive: true, mode: 0o700 });
    const stageMeta = join(inboxRoot, `.keelbay-${delivery.submissionId}.meta`);
    const stageBody = join(inboxRoot, `.keelbay-${delivery.submissionId}.body`);
    const tombstoneJson = join(sessDir, `${stamp}_op-${delivery.submissionId}.json`);
    writeFileSync(stageMeta, JSON.stringify({ messageId: msg.id, submissionId: delivery.submissionId }));
    writeFileSync(stageBody, "payload body");
    linkSync(stageMeta, tombstoneJson);
    writeFileSync(join(inboxRoot, ".keelbay-anonymous-leak.body"), "leftover");
    writeFileSync(join(inboxRoot, ".keelbay-anonymous-leak.meta"), "{}");

    adapter.discardInterruptedStages([{ ...delivery, state: "dispatching" }]);
    expect(readdirSync(inboxRoot).some((f) => f.startsWith(".keelbay-"))).toBe(false);
    expect(readdirSync(sessDir)).toEqual([`${stamp}_op-${delivery.submissionId}.json`]);
    await expect(adapter.inject(session, msg, "payload body", delivery)).rejects.toMatchObject({ code: "EEXIST" });

    // 1B) Explicit retry with a fresh `submissionId` (matching `retryUncertain()`) publishes cleanly,
    //     and after consumer deletes `.txt`, the new `.json` tombstone ALSO blocks same-ID replay!
    const retryDelivery = { ...delivery, submissionId: "sub_sigkill_2" } as unknown as Delivery;
    const retried = await adapter.inject(session, msg, "payload body", retryDelivery);
    expect(retried.ok).toBe(true);
    if (!retried.ok) throw new Error("expected fresh-submissionId retry inject to succeed");
    expect(retried.nativeMessageId).toBe(join(sessDir, `${stamp}_op-sub_sigkill_2.txt`));
    rmSync(retried.nativeMessageId!, { force: true });
    adapter.discardInterruptedStages([retryDelivery]);
    expect(readdirSync(sessDir)).toContain(`${stamp}_op-sub_sigkill_2.json`);
    await expect(adapter.inject(session, msg, "payload body", retryDelivery)).rejects.toMatchObject({ code: "EEXIST" });

    // 2) W10-DEFECT-11: pid-0 and signed 32-bit overflow PIDs MUST report offline (never ready=true)!
    expect(await adapter.readiness({ ...session, nativeIdentity: "pid-0" })).toMatchObject({
      ready: false,
      reason: "offline",
    });
    expect(await adapter.readiness({ ...session, nativeIdentity: "pid-2147483648" })).toMatchObject({
      ready: false,
      reason: "offline",
    });
    expect(await adapter.readiness({ ...session, nativeIdentity: "pid-4294967295" })).toMatchObject({
      ready: false,
      reason: "offline",
    });

    // 3) W10-DEFECT-12: symlinked session dir MUST fail closed on verify() and inject()!
    const outside = makeTempDir("keelbay-w10-outside-");
    const symSess = { ...session, nativeIdentity: "sym-target" };
    mkdirSync(join(inboxRoot, "codex"), { recursive: true });
    symlinkSync(outside, join(inboxRoot, "codex", "sym-target"), "dir");
    expect(await adapter.inject(symSess, msg, "nope", { ...delivery, submissionId: "sub_sym" })).toMatchObject({
      ok: false,
      rejectedBeforeStart: true,
    });
    expect(await adapter.verify(symSess, msg, "00000000", "nope", delivery)).toEqual({ status: "unknown" });
  });

  it("W10-DEFECT-01 & W10-DEFECT-02 [P2]: WorkAcceptance & currentQuestion enforce room boundary checks and fail closed on legacy questions lacking trustTopology", async () => {
    await withIsolatedRuntime("keelbay-w10-def0102-", async (rt) => {
      const sLead = rt.bus.registerSession({
        session: {
          id: "s_lead",
          provider: "codex",
          harness: "cli",
          host: "local",
          nativeIdentity: "lead-01",
          displayName: "Lead",
          alias: "lead",
          communicationEnabled: true,
        },
        participantId: "p_lead",
      }).session;
      const sWorker = rt.bus.registerSession({
        session: {
          id: "s_worker",
          provider: "claude",
          harness: "cli",
          host: "local",
          nativeIdentity: "worker-01",
          displayName: "Worker",
          alias: "worker",
          communicationEnabled: true,
        },
        participantId: "p_worker",
      }).session;
      rt.bus.createRoom({ id: "room_q", title: "Clarification Boundary Room", createdBy: "user", wakeMode: "swarm" });
      await rt.bus.joinRoom({ conversationId: "room_q", participantId: "p_lead" });
      await rt.bus.joinRoom({ conversationId: "room_q", participantId: "p_worker" });

      const host = rt.modules as any;
      const rev = host.roomAccessView("room_q").revision;
      host.authorize({
        roomId: "room_q",
        sessionId: sLead.id,
        delegate: true,
        auto: true,
        accept: true,
        expectedRevision: rev,
        idempotencyKey: "grant-lead-q",
      });

      const started: any = await rt.modules.call(sLead.id, "keelbay_work_start", {
        roomId: "room_q",
        assignee: sWorker.id,
        objective: "Verify boundary invalidation",
        effect: "local",
        requiredItems: ["summary"],
        idempotencyKey: "work-q-1",
      });
      const wg1: any = await rt.modules.call(sWorker.id, "keelbay_work_get", { workId: started.workId });
      await rt.modules.call(sWorker.id, "keelbay_work_submit", {
        workId: started.workId,
        attemptId: wg1.steps[0].attempt.id,
        items: [{ name: "summary", text: "Completed deliverable." }],
        idempotencyKey: "sub-q-1",
      });
      const wgLead: any = await rt.modules.call(sLead.id, "keelbay_work_get", { workId: started.workId });
      const qId = wgLead.askUser.selection;
      await rt.modules.call(sLead.id, "keelbay_work_ask", {
        workId: started.workId,
        expectedRevision: wgLead.revision,
        selection: qId,
        question: "Confirm under shared boundary?",
        reason: "Need human confirmation",
      });
      const wgAfterAsk: any = await rt.modules.call("user", "keelbay_work_get", { workId: started.workId });
      await rt.modules.call("user", "keelbay_work_answer", {
        workId: started.workId,
        expectedRevision: wgAfterAsk.revision,
        questionId: qId,
        answer: "Approved under shared boundary.",
      });

      // Mutate room trust topology AFTER clarification answer!
      host.setRoomTrustTopology("room_q", "personal_team");
      const workRec = host.service("work").records.get(started.workId);
      expect(currentQuestion(workRec, host)).toBeUndefined();

      // Accept work AFTER boundary change -> immutable acceptance record MUST NOT carry stale pre-change questionId!
      const wgPreAccept: any = await rt.modules.call(sLead.id, "keelbay_work_get", { workId: started.workId });
      await rt.modules.call(sLead.id, "keelbay_work_accept", {
        workId: started.workId,
        expectedRevision: wgPreAccept.revision,
        attemptIds: [wg1.steps[0].attempt.id],
        idempotencyKey: "accept-q-1",
        note: "Accepted after boundary change",
      });
      const latestAcc = host.acceptanceHistory(started.workId).at(-1);
      expect(latestAcc?.questionId).toBeUndefined();

      // W10-DEFECT-02: Legacy question without trustTopology MUST fail closed when host is provided after boundary change!
      const legacyWork = structuredClone(workRec);
      const legacyQ = legacyWork.questions.at(-1);
      delete legacyQ.trustTopology;
      delete legacyQ.roomAccessRevision;
      delete legacyQ.roomPolicyRevision;
      expect(currentQuestion(legacyWork, host)).toBeUndefined();
    });
  });

  it("W10-DEFECT-03/04/05 [P2/P3]: RoomGrants.authorize preserves trustTopology metadata; ProjectCatalog enforces CAS expectedRevision and bumps revision on auto-revoke", async () => {
    await withIsolatedRuntime("keelbay-w10-def030405-", async (rt) => {
      const sA = rt.bus.registerSession({
        session: {
          id: "s_a3",
          provider: "codex",
          harness: "cli",
          host: "local",
          nativeIdentity: "sa3",
          displayName: "A3",
          alias: "a3",
          communicationEnabled: true,
        },
        participantId: "p_a3",
      }).session;
      const sB = rt.bus.registerSession({
        session: {
          id: "s_b3",
          provider: "claude",
          harness: "cli",
          host: "local",
          nativeIdentity: "sb3",
          displayName: "B3",
          alias: "b3",
          communicationEnabled: true,
        },
        participantId: "p_b3",
      }).session;
      rt.bus.createRoom({ id: "room_g", title: "Grants & Trust CAS Room", createdBy: "user", wakeMode: "swarm" });
      await rt.bus.joinRoom({ conversationId: "room_g", participantId: "p_a3" });
      await rt.bus.joinRoom({ conversationId: "room_g", participantId: "p_b3" });
      const host = rt.modules as any;

      // W10-DEFECT-03: authorize() MUST preserve trustTopology / trustUpdatedAt / trustDowngradeReason!
      host.setRoomTrustTopology("room_g", "personal_team");
      host.setRoomTrustTopology("room_g", "shared_boundary");
      const beforeState = structuredClone(host.roomGrants.roomAccess.get("room_g"));
      expect(beforeState.trustTopology).toBe("shared_boundary");
      expect(beforeState.trustDowngradeReason).toBe("owner_downgrade");

      const rev = host.roomAccessView("room_g").revision;
      host.authorize({
        roomId: "room_g",
        sessionId: sA.id,
        delegate: true,
        auto: false,
        accept: false,
        expectedRevision: rev,
        idempotencyKey: "auth-preserve-topo",
      });
      const afterState = host.roomGrants.roomAccess.get("room_g");
      expect(afterState.trustTopology).toBe("shared_boundary");
      expect(afterState.trustUpdatedAt).toBe(beforeState.trustUpdatedAt);
      expect(afterState.trustDowngradeReason).toBe("owner_downgrade");

      // W10-DEFECT-04: setTrustPolicy enforces expectedRevision CAS so delayed requests CANNOT resurrect revoked grants!
      const ctx = host.service("context");
      const proj = ctx.project({ title: "CAS Project", sources: ["room_g"] });
      const exp = new Date(Date.now() + 3600_000).toISOString();
      const tp1 = ctx.setProjectTrustPolicy({
        projectId: proj.id,
        expectedRevision: 0,
        allowedSources: ["room_g"],
        excludedSources: [],
        targetSessions: [sB.id],
        expiresAt: exp,
      });
      expect(tp1.revision).toBe(1);

      const revoked = ctx.revokeProjectTrustPolicy(proj.id);
      expect(revoked.revision).toBe(2);

      // Delayed stale retry with omitted expectedRevision OR old expectedRevision=0/1 MUST fail closed with 409 stale_revision!
      expect(() =>
        ctx.setProjectTrustPolicy({
          projectId: proj.id,
          allowedSources: ["room_g"],
          excludedSources: [],
          targetSessions: [sB.id],
          expiresAt: exp,
        }),
      ).toThrow(/stale_revision/);
      expect(() =>
        ctx.setProjectTrustPolicy({
          projectId: proj.id,
          expectedRevision: 1,
          allowedSources: ["room_g"],
          excludedSources: [],
          targetSessions: [sB.id],
          expiresAt: exp,
        }),
      ).toThrow(/stale_revision/);

      // Fresh call with exact observed expectedRevision=2 succeeds cleanly -> rev 3!
      const tp3 = ctx.setProjectTrustPolicy({
        projectId: proj.id,
        expectedRevision: 2,
        allowedSources: ["room_g"],
        excludedSources: [],
        targetSessions: [sB.id],
        expiresAt: exp,
      });
      expect(tp3.revision).toBe(3);

      // W10-DEFECT-05: Removing allowed source via project() bumps trustPolicy.revision (3 -> 4) and sets revokedAt!
      ctx.project({ projectId: proj.id, expectedRevision: proj.revision, title: "CAS Project", sources: [] });
      const afterRemove = ctx.getProjectTrustPolicy(proj.id);
      expect(afterRemove.active).toBe(false);
      expect(afterRemove.trustPolicy.revokedAt).toBeTruthy();
      expect(afterRemove.trustPolicy.revision).toBe(4);
    });
  });

  it("ux-polish/02/03/04 & vis-check: accessible answer textarea, 400% short-viewport scroll, human-first Audit Markdown Provenance, Markdown-stripped previews, participant sender resolution, and CSS_PX_FONT_HITS === 0", () => {
    // 1) CSS_PX_FONT_HITS === 0 across all frontend CSS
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

    // 2) ux-polish: work-question.ts gives <textarea data-work-field="answer"> explicit <label for> + aria-label
    const workQuestionSrc = readFileSync(join(REPO_ROOT, "apps/web/src/work-question.ts"), "utf8");
    expect(workQuestionSrc).toMatch(/<textarea[^>]*aria-label="[^"]*tr\("Your answer"\)[^"]*"[^>]*data-work-field="answer"/);

    // 3) ux-polish + ux-check: .app-shell container-type:size + @container (max-height: 20rem) unified scroll
    const protoCss = readFileSync(join(REPO_ROOT, "apps/web/src/prototype.css"), "utf8");
    expect(protoCss).toMatch(/\.app-shell\s*\{[^}]*container-type:\s*size;/s);
    const workbenchCss = readFileSync(join(REPO_ROOT, "apps/web/src/workbench.css"), "utf8");
    expect(workbenchCss).toMatch(/@container\s*\(max-height:\s*20rem\)\s*\{[^}]*\.main-panel\s*\{[^}]*overflow-y:\s*auto;/s);

    // 4) ux-polish & vis-check: shared stripPlainMarkdown & participantId resolution
    const formatSrc = readFileSync(join(REPO_ROOT, "apps/web/src/format.ts"), "utf8");
    expect(formatSrc).toContain("export function stripPlainMarkdown");
    expect(formatSrc).toContain("m.sessionByParticipant.get(id)");
    const deliverySrc = readFileSync(join(REPO_ROOT, "apps/web/src/workbench-delivery.ts"), "utf8");
    expect(deliverySrc).toContain("stripPlainMarkdown(clean)");
    const readerSrc = readFileSync(join(REPO_ROOT, "apps/web/src/workbench-reader.ts"), "utf8");
    expect(readerSrc).toContain("stripPlainMarkdown(c.excerpt)");

    // 5) ux-polish: Human-first Audit Projection Markdown preserves line 0 + all machine metadata under ## Provenance
    const md = renderAuditProjectionMarkdown(
      {
        derivedOnly: true,
        writable: false,
        workId: "work_ux03_check",
        roomId: "room_ux03",
        revision: 1,
        control: "active",
        state: "awaiting_acceptance",
        policyEpoch: 7,
        observedAt: "2026-12-30T03:00:00.000Z",
        accepted: false,
        nextActor: "user",
        userDecision: "accept",
        candidates: [
          {
            producerStepId: "author_audit",
            producerStepTitle: "Author Boundary Audit",
            producerSessionId: "s_codex",
            producerAttemptId: "att_1",
            candidateDigest: "c".repeat(64),
            items: [{ ref: "output:att_1/report.md", name: "report.md", contentHash: "d".repeat(64) }],
            coverage: { totalItems: 1, coveredItems: 1, uncoveredRefs: [] },
            consensus: "passed",
            currentVerdicts: [],
            historicalVerdicts: [],
            ordinaryConsumers: [],
          },
        ],
        traceSummary: {
          roomId: "room_ux03",
          workId: "work_ux03_check",
          revision: 1,
          traceIds: ["work_work_ux03_check"],
          workStatus: "delivered",
          activeReleaseCount: 0,
          withdrawnReleaseCount: 0,
        },
      },
      undefined,
      undefined,
      "Self-Bootstrap Acceptance Boundary Audit",
    );
    const mdLines = md.split("\n");
    expect(mdLines[0]).toBe("# Audit Projection · work_ux03_check");
    expect(mdLines[1]).toContain("> **Work**: Self-Bootstrap Acceptance Boundary Audit");
    expect(md).toContain("## Candidate `author_audit` — Author Boundary Audit — consensus: `passed`");
    expect(md).toContain("## Provenance");
    expect(md.indexOf("## Candidate")).toBeLessThan(md.indexOf("## Provenance"));
    expect(md).toContain("SEC-01=0");
    expect(md).toContain("producerAttempt=`att_1`");
    expect(md).toContain("candidateDigest=`" + "c".repeat(64) + "`");
  });
});
