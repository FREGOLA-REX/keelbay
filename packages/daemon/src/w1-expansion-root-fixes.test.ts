/**
 * Wave 1 Open-Ended Expansion + Mode C root-fix negative regression suite:
 * - P0 `a11y-check-SEAT-READER-BYPASS`: single-source `Host.isExternalReaderSession(s)` closing all 5 co-source holes
 *   (`host.hasActiveExternalReader`, `host.hasOutboundCrossRoomShare`, `MemoryBus.enterRoom` DI hook,
 *    `POST /api/owner/confirm-reader` atomic downgrade, and `AssetRecall.userCardAllowed` fail-closed across all scopes).
 * - P1 `a11y-check-PREVIEW-EPOCH`: `keelbay_work_control` revision bump + all 4 preview/selection digests bound to room boundary.
 * - P1 `a11y-check-UI-STEP-BADGE-MISMATCH`: `AuditProjection` candidate consensus & review seat status 1:1 with DAG.
 * - P1 `a11y-check-MOBILE-390-RAIL-DRAWER-CLIP` + P2 `a11y-check-UI-FALLBACK-HIDDEN` + P2 `a11y-check-SHARED-BOUNDARY-VISIBILITY`.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ownerKeyPath } from "./identity.js";
import { createRuntime, seedDemoRoom, type DaemonRuntime } from "./runtime.js";
import { readerCatalogRevision } from "./server-routes.js";
import { startServer } from "./server.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

describe("Wave 1 Root-Fix Closure (P0/P1/P2 Negative Regressions)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop()!;
      await fn();
    }
    vi.unstubAllEnvs();
  });

  async function bootHttpServer() {
    const root = mkdtempSync(join(tmpdir(), "keelbay-w1-fix-"));
    vi.stubEnv("KEELBAY_HOME", root);
    vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
    const started = await startServer(0, { native: () => [], seedDemo: true });
    const ownerKey = readFileSync(ownerKeyPath(root), "utf8").trim();
    const base = `http://127.0.0.1:${started.port}`;
    const api = async (method: "GET" | "POST" | "DELETE", path: string, body?: unknown, extraHeaders?: Record<string, string>) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${ownerKey}`,
          ...(extraHeaders ?? {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      return { status: res.status, json: text ? JSON.parse(text) : {} };
    };
    const tool = async (name: string, body: object = {}, actor = "user"): Promise<any> =>
      started.runtime.modules.call(actor, `keelbay_${name}`, body);
    cleanups.push(async () => {
      await new Promise<void>((r) => started.server.close(() => r()));
      rmSync(root, { recursive: true, force: true });
    });
    return { root, started, runtime: started.runtime, api, tool, base, ownerKey };
  }

  async function seedUserCardForBuilder(rt: DaemonRuntime, roomId: string) {
    const learning = rt.modules.service("learning")!;
    const p = learning.runtime.policy;
    learning.runtime.configure({
      expectedRevision: p.revision,
      enabled: ["memory"],
      dailySteps: p.dailySteps,
      idleSeconds: p.idleSeconds,
      paused: p.paused,
      autoCapture: true,
    });
    const dm = rt.bus.ensureDirectConversation("s_builder");
    const msg = await rt.bus.send({
      conversationId: dm.id,
      senderId: "user",
      source: "user",
      target: { kind: "participant", id: "p_builder" },
      text: "PRIVATE_CARD_PREF_7741: Always respond in concise tabular bullets.",
      idempotencyKey: `uc-dm-${Date.now()}-${Math.random()}`,
    });
    const ctx = rt.modules.service("context")!;
    let gid = "";
    rt.store.command(rt.bus, (tx) => {
      gid = ctx.issueAutoLearningGrant(tx, {
        source: dm.id,
        key: `${msg.message.id}@${msg.message.revision}`,
        recipient: "s_builder",
      })!;
    });
    expect(gid).toBeTruthy();
    const proposed = (await rt.modules.call("user", "keelbay_memory_propose", {
      kind: "usercard",
      topic: "Builder formatting preference",
      content: "PRIVATE_CARD_PREF_7741: Always respond in concise tabular bullets.",
      scope: { kind: "session", id: "s_builder" },
      grants: [gid],
    })) as { id: string; assetId: string; hash: string; revision: number };
    await rt.modules.call("user", "keelbay_asset_decide", {
      assetId: proposed.assetId,
      version: proposed.id,
      hash: proposed.hash,
      expectedRevision: proposed.revision,
      action: "adopt",
      reason: "Adopt test UserCard",
    });
    return { versionId: proposed.id, roomId };
  }

  it("P0 a11y-check-SEAT-READER-BYPASS: closes all 5 co-source holes (confirm-reader atomic downgrade, enterRoom DI hook, outbound cross-room share, UserCard fail-closed across all scopes, and snapshot roomExternalReaders)", async () => {
    const { runtime: rt, api } = await bootHttpServer();
    const roomId = "room_dev";

    // Upgrade room_dev to personal_team and seed a private session UserCard for s_builder.
    const ptSet = rt.modules.setRoomTrustTopology(roomId, "personal_team");
    expect(ptSet.trustTopology).toBe("personal_team");
    const { versionId: seededCardVerId } = await seedUserCardForBuilder(rt, roomId);
    const learningReg = rt.modules.service<import("./modules/learning/registry.js").Registry>("learning")!;
    const seededCardVer = learningReg.version(seededCardVerId)!;
    const workspaceUserCard = { ...seededCardVer, scope: { kind: "workspace" as const } };

    // Positive control BEFORE external reader pairing: personal_team, 1-on-1 DM, AND workspace-scoped UserCard are all permitted!
    const supRoomBefore = await rt.modules.supply({ actor: "s_builder", roomId, query: "PRIVATE_CARD_PREF_7741" });
    expect(supRoomBefore.resources.some((r) => r.kind === "usercard")).toBe(true);
    const supDmBefore = await rt.modules.supply({ actor: "s_builder", query: "PRIVATE_CARD_PREF_7741" });
    expect(supDmBefore.resources.some((r) => r.kind === "usercard")).toBe(true);
    expect(learningReg.recall.userCardAllowed(workspaceUserCard, { actor: "s_builder", query: "PRIVATE_CARD_PREF_7741" })).toBe(true);
    expect(rt.modules.isExternalReaderSession("s_builder")).toBe(false);

    // Hole 1 & 4: Pair an external reader onto EXISTING local member seat `s_builder` via POST /api/owner/confirm-reader!
    const epochBefore = rt.store.provenance.epoch;
    const proof = "a".repeat(64);
    const commitment = createHash("sha256").update(proof).digest("hex");
    const req1 = await api("POST", "/api/pair/request", { commitment });
    expect(req1.status).toBe(200);
    const confirm1 = await api("POST", "/api/owner/confirm-reader", {
      code: req1.json.code,
      sessionId: "s_builder",
      epoch: rt.bus.sessions.get("s_builder")!.bindingEpoch ?? 1,
    });
    expect(confirm1.status).toBe(200);

    // MUST immediately mark s_builder as external reader, atomically downgrade room_dev -> shared_boundary,
    // advance policyEpoch, block re-upgrading to personal_team, and expose roomExternalReaders in /api/snapshot!
    expect(rt.modules.isExternalReaderSession("s_builder")).toBe(true);
    expect(rt.modules.hasActiveExternalReader(roomId)).toBe(true);
    expect(rt.modules.roomTrustTopology(roomId)).toBe("shared_boundary");
    expect(rt.bus.conversations.get(roomId)?.trustTopology).toBe("shared_boundary");
    expect(rt.store.provenance.epoch).toBeGreaterThan(epochBefore);
    expect(() => rt.modules.setRoomTrustTopology(roomId, "personal_team")).toThrow("external_reader_present");

    const snap = await api("GET", "/api/snapshot");
    expect(snap.status).toBe(200);
    expect(snap.json.roomExternalReaders?.[roomId]).toBe(true);
    expect(snap.json.conversations.find((c: any) => c.id === roomId)?.trustTopology).toBe("shared_boundary");

    // Hole 5 (incl. Codex E1): UserCard MUST fail closed across room, 1-on-1 DM, AND workspace scopes for seat-attached external reader!
    const supRoomAfter = await rt.modules.supply({ actor: "s_builder", roomId, query: "PRIVATE_CARD_PREF_7741" });
    expect(supRoomAfter.resources.some((r) => r.kind === "usercard")).toBe(false);
    const supDmAfter = await rt.modules.supply({ actor: "s_builder", query: "PRIVATE_CARD_PREF_7741" });
    expect(supDmAfter.resources.some((r) => r.kind === "usercard")).toBe(false);
    expect(learningReg.recall.userCardAllowed(workspaceUserCard, { actor: "s_builder", query: "PRIVATE_CARD_PREF_7741" })).toBe(false);
    expect(learningReg.recall.userCardAllowed(workspaceUserCard, { actor: "s_builder", roomId, query: "PRIVATE_CARD_PREF_7741" })).toBe(false);

    // Codex E1: Inject transaction failure mid-way through confirm-reader's multi-room downgrade loop
    // and prove atomic rollback leaves ZERO partial room downgrade and ZERO half-confirmed external reader!
    rt.bus.registerSession({
      session: {
        id: "s_rb_seat",
        alias: "rb-seat",
        provider: "codex",
        harness: "cli",
        host: "terminal",
        nativeIdentity: "rb-seat-id-1",
        displayName: "Rollback Seat",
        communicationEnabled: true,
      },
      participantId: "p_rb_seat",
    });
    const ptRb1 = rt.bus.createRoom({ id: "room_pt_rb1", title: "PT Rollback 1", createdBy: "user", trustTopology: "personal_team" });
    const ptRb2 = rt.bus.createRoom({ id: "room_pt_rb2", title: "PT Rollback 2", createdBy: "user", trustTopology: "personal_team" });
    await rt.bus.joinRoom({ conversationId: ptRb1.id, participantId: "p_rb_seat" });
    await rt.bus.joinRoom({ conversationId: ptRb2.id, participantId: "p_rb_seat" });
    expect(rt.modules.roomTrustTopology(ptRb1.id)).toBe("personal_team");
    expect(rt.modules.roomTrustTopology(ptRb2.id)).toBe("personal_team");
    const epochBeforeRb = rt.store.provenance.epoch;
    const reqRb = await api("POST", "/api/pair/request", {
      commitment: createHash("sha256").update("d".repeat(64)).digest("hex"),
    });
    expect(reqRb.status).toBe(200);
    const origDowngrade = rt.modules.downgradePersonalTeam.bind(rt.modules);
    let downgradeCalls = 0;
    const spyDowngrade = vi.spyOn(rt.modules, "downgradePersonalTeam").mockImplementation((tx, rid, reason) => {
      downgradeCalls += 1;
      if (downgradeCalls === 2) throw new Error("injected_confirm_reader_tx_failure");
      return origDowngrade(tx, rid, reason);
    });
    try {
      const failConfirm = await api("POST", "/api/owner/confirm-reader", {
        code: reqRb.json.code,
        sessionId: "s_rb_seat",
        epoch: 1,
      });
      expect(failConfirm.status).toBeGreaterThanOrEqual(400);
      expect(String(failConfirm.json?.error ?? "")).toContain("injected_confirm_reader_tx_failure");
    } finally {
      spyDowngrade.mockRestore();
    }
    expect(downgradeCalls).toBe(2);
    expect(rt.bindings.hasExternalReader("s_rb_seat")).toBe(false);
    expect(rt.modules.isExternalReaderSession("s_rb_seat")).toBe(false);
    expect(rt.bus.conversations.get(ptRb1.id)?.trustTopology).toBe("personal_team");
    expect(rt.bus.conversations.get(ptRb2.id)?.trustTopology).toBe("personal_team");
    expect(rt.modules.roomTrustTopology(ptRb1.id)).toBe("personal_team");
    expect(rt.modules.roomTrustTopology(ptRb2.id)).toBe("personal_team");
    expect(rt.store.provenance.epoch).toBe(epochBeforeRb);

    // Hole 3: Attach external reader to a NON-MEMBER local seat FIRST, then joinRoom() into a fresh personal_team room!
    rt.bus.registerSession({
      session: {
        id: "s_local_ext",
        alias: "local-ext",
        provider: "codex",
        harness: "cli",
        host: "terminal",
        nativeIdentity: "local-ext-id-1",
        displayName: "Local Ext",
        communicationEnabled: true,
      },
      participantId: "p_local_ext",
    });
    const ptRoom2 = rt.bus.createRoom({ id: "room_pt2", title: "PT Room 2", createdBy: "user", trustTopology: "personal_team" });
    await rt.bus.joinRoom({ conversationId: ptRoom2.id, participantId: "p_lead" });
    expect(rt.modules.roomTrustTopology(ptRoom2.id)).toBe("personal_team");

    const proof2 = "b".repeat(64);
    const req2 = await api("POST", "/api/pair/request", { commitment: createHash("sha256").update(proof2).digest("hex") });
    const conf2 = await api("POST", "/api/owner/confirm-reader", {
      code: req2.json.code,
      sessionId: "s_local_ext",
      epoch: 1,
    });
    expect(conf2.status).toBe(200);
    expect(rt.modules.isExternalReaderSession("s_local_ext")).toBe(true);
    // Room 2 is still personal_team before s_local_ext joins.
    expect(rt.modules.roomTrustTopology(ptRoom2.id)).toBe("personal_team");

    // Joining s_local_ext into ptRoom2 MUST atomically trigger MemoryBus.enterRoom() downgrade!
    const epochBeforeJoin = rt.store.provenance.epoch;
    await rt.bus.joinRoom({ conversationId: ptRoom2.id, participantId: "p_local_ext" });
    expect(rt.modules.roomTrustTopology(ptRoom2.id)).toBe("shared_boundary");
    expect(rt.bus.conversations.get(ptRoom2.id)?.trustTopology).toBe("shared_boundary");
    expect(rt.store.provenance.epoch).toBeGreaterThan(epochBeforeJoin);

    // Hole 2: Outbound cross-room share to seat-attached external reader MUST be detected by hasOutboundCrossRoomShare!
    const ptRoom3 = rt.bus.createRoom({ id: "room_pt3", title: "PT Room 3", createdBy: "user", trustTopology: "personal_team" });
    await rt.bus.joinRoom({ conversationId: ptRoom3.id, participantId: "p_reviewer" });
    await rt.bus.send({
      conversationId: ptRoom3.id,
      senderId: "user",
      source: "user",
      target: { kind: "room", id: ptRoom3.id },
      text: "Room 3 internal note for outbound cross-room share check",
      idempotencyKey: "pt-room3-seed-msg",
    });
    expect(rt.modules.hasOutboundCrossRoomShare(ptRoom3.id)).toBe(false);
    const shareSelection = {
      source: ptRoom3.id,
      recipient: "s_local_ext",
      objective: "cross-room share to external-reader-paired seat",
      all: true,
    };
    const sharePrev = (await rt.modules.call("user", "keelbay_context_preview", shareSelection)) as { preview: string };
    await rt.modules.call("user", "keelbay_context_grant", {
      selection: shareSelection,
      preview: sharePrev.preview,
      idempotencyKey: "pt-room3-cross-share",
    });
    expect(rt.modules.hasOutboundCrossRoomShare(ptRoom3.id)).toBe(true);
    expect(rt.modules.roomTrustTopology(ptRoom3.id)).toBe("shared_boundary");
  });

  it("P1 a11y-check-PREVIEW-EPOCH: work_control bumps revision while preserving history, and policyEpoch/trust changes invalidate all 4 preview/selection entry points", async () => {
    const { runtime: rt, tool } = await bootHttpServer();
    const roomId = "room_dev";
    rt.bus.registerSession({
      session: {
        id: "s_alt",
        alias: "alt",
        provider: "codex",
        harness: "cli",
        host: "terminal",
        nativeIdentity: "alt-native-1",
        displayName: "Alternate",
        communicationEnabled: true,
      },
      participantId: "p_alt",
    });
    await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_alt" });

    // 1) Recovery preview invalidation on both work_control(pause/resume) AND same-revision policyEpoch/trust change:
    // Mark s_builder running first so s_a's delivery stays queued and can be cancelled cleanly for recoveryOptions.
    await rt.bus.reportExecution("s_builder", "running");
    const wRec = await tool("plan_set", {
      roomId,
      objective: "Recovery preview epoch test",
      autoDispatch: true,
      steps: [
        { id: "s_a", title: "Produce", effect: "local", assignee: "s_builder", produces: ["out"] },
        { id: "s_b", title: "Review", effect: "local", assignee: "s_reviewer", requireInputReview: true, inputs: [{ stepId: "s_a", item: "out", review: "target" }], produces: ["verdict"] },
      ],
      idempotencyKey: "w1-rec-plan",
    });
    const wRecView1 = await tool("work_get", { workId: wRec.workId });
    const a1Id = wRecView1.steps[0].current as string;
    const delA1 = rt.bus.deliveriesForMessage("msg_module_" + a1Id)[0]!;
    rt.bus.cancelDelivery({ deliveryId: delA1.id, actorId: "user" });
    await rt.bus.reportExecution("s_builder", "idle");
    const wRecViewCancelled = await tool("work_get", { workId: wRec.workId });
    const altChoice1 = wRecViewCancelled.steps[0].recovery?.choices?.find((c: any) => c.sessionId === "s_alt");
    expect(altChoice1?.preview).toMatch(/^[a-f0-9]{64}$/);

    // Pause -> revision MUST increment 1 -> 2, and non-owner builder MUST keep attempt read access via w.history!
    const pauseRec = await tool("work_control", {
      workId: wRec.workId,
      expectedRevision: 1,
      action: "pause",
      reason: "Pause check",
      idempotencyKey: "w1-rec-pause",
    });
    expect(pauseRec.revision).toBe(2);
    // Stale expectedRevision: 1 on resume MUST fail with stale_revision!
    await expect(
      tool("work_control", {
        workId: wRec.workId,
        expectedRevision: 1,
        action: "resume",
        reason: "Stale resume",
        idempotencyKey: "w1-rec-resume-stale",
      }),
    ).rejects.toThrow("stale_revision");
    const resumeRec = await tool("work_control", {
      workId: wRec.workId,
      expectedRevision: 2,
      action: "resume",
      reason: "Valid resume",
      idempotencyKey: "w1-rec-resume-ok",
    });
    expect(resumeRec.revision).toBe(3);

    // Pre-pause preview MUST be rejected even with updated expectedRevision: 3!
    await expect(
      tool("work_dispatch", {
        workId: wRec.workId,
        expectedRevision: 3,
        stepId: "s_a",
        retryOf: a1Id,
        reason: "Stale pre-pause preview",
        replacement: { sessionId: "s_alt", preview: altChoice1.preview },
        idempotencyKey: "w1-rec-stale-pre-pause",
      }),
    ).rejects.toThrow("reassignment_changed");

    // Re-read fresh preview at revision 3, then change room trust topology (policyEpoch advances, work revision stays 3!):
    const wRecView3 = await tool("work_get", { workId: wRec.workId });
    const altChoice3 = wRecView3.steps[0].recovery?.choices?.find((c: any) => c.sessionId === "s_alt");
    expect(altChoice3?.preview).toBeTruthy();
    expect(altChoice3.preview).not.toBe(altChoice1.preview);

    rt.modules.setRoomTrustTopology(roomId, "personal_team");
    await expect(
      tool("work_dispatch", {
        workId: wRec.workId,
        expectedRevision: 3,
        stepId: "s_a",
        retryOf: a1Id,
        reason: "Stale pre-epoch preview",
        replacement: { sessionId: "s_alt", preview: altChoice3.preview },
        idempotencyKey: "w1-rec-stale-epoch",
      }),
    ).rejects.toThrow("reassignment_changed");

    // 2) acceptanceSelection, attemptSelection (askUser), and correctionSelection invalidation on same-revision policyEpoch bump:
    rt.modules.authorize({
      roomId,
      sessionId: "s_lead",
      delegate: true,
      auto: true,
      accept: true,
      expectedRevision: rt.modules.roomRevision(roomId),
    });
    const wAcc = await tool(
      "work_start",
      {
        roomId,
        assignee: "s_builder",
        effect: "local",
        completionPolicy: "owner_acceptance",
        objective: "Accept & ask epoch guard",
        requiredItems: ["out"],
        idempotencyKey: "w1-acc-start",
      },
      "s_lead",
    );
    await tool("work_submit", { workId: wAcc.workId, attemptId: wAcc.attemptId, consumed: [], items: [{ name: "out", text: "ok" }], idempotencyKey: "w1-acc-sub" }, "s_builder");
    const userAccView = await tool("work_get", { workId: wAcc.workId }, "user");
    const leadAskView = await tool("work_get", { workId: wAcc.workId }, "s_lead");
    expect(userAccView.selection).toMatch(/^[a-f0-9]{32}$/);
    expect(leadAskView.askUser?.selection).toMatch(/^[a-f0-9]{32}$/);

    // Flip room trust topology -> bumps policyEpoch without changing wAcc.revision!
    rt.modules.setRoomTrustTopology(roomId, "shared_boundary");
    await expect(
      tool("work_accept", {
        workId: wAcc.workId,
        expectedRevision: userAccView.revision,
        selection: userAccView.selection,
        note: "Stale selection after trust downgrade",
      }),
    ).rejects.toThrow("stale_selection_read_work_get");
    await expect(
      tool(
        "work_ask",
        {
          workId: wAcc.workId,
          expectedRevision: leadAskView.revision,
          selection: leadAskView.askUser.selection,
          question: "Stale ask?",
          reason: "Epoch moved",
        },
        "s_lead",
      ),
    ).rejects.toThrow("question_unavailable");

    // Codex E2: Create a live WorkQuestion, then change room trust boundary -> answering with old questionId MUST reject!
    const freshLeadAskView = await tool("work_get", { workId: wAcc.workId }, "s_lead");
    const freshSelection = freshLeadAskView.askUser.selection as string;
    await tool(
      "work_ask",
      {
        workId: wAcc.workId,
        expectedRevision: freshLeadAskView.revision,
        selection: freshSelection,
        question: "Confirm boundary before finalizing?",
        reason: "E2 trust-boundary check",
      },
      "s_lead",
    );
    const viewWithLiveQuestion = await tool("work_get", { workId: wAcc.workId }, "user");
    expect(viewWithLiveQuestion.questions?.some((q: any) => q.id === freshSelection)).toBe(true);
    expect(viewWithLiveQuestion.userDecision).toBe("answer");
    rt.modules.setRoomTrustTopology(roomId, "personal_team");
    await expect(
      tool(
        "work_answer",
        {
          workId: wAcc.workId,
          expectedRevision: viewWithLiveQuestion.revision,
          questionId: freshSelection,
          answer: "Stale answer after room trust boundary changed",
        },
        "user",
      ),
    ).rejects.toThrow("question_unavailable");
    rt.modules.setRoomTrustTopology(roomId, "shared_boundary");

    // 3) correctionSelection invalidation on same-revision policyEpoch bump:
    const wCor = await tool("plan_set", {
      roomId,
      objective: "Correction selection epoch test",
      autoDispatch: true,
      steps: [
        { id: "p", title: "Produce", effect: "local", assignee: "s_builder", produces: ["doc"] },
        { id: "r", title: "Review", effect: "local", assignee: "s_reviewer", requireInputReview: true, inputs: [{ stepId: "p", item: "doc", review: "target" }], produces: ["rep"] },
      ],
      idempotencyKey: "w1-cor-plan",
    });
    const pAtt = (await tool("work_get", { workId: wCor.workId }, "s_builder")).steps[0].current;
    await tool("work_submit", { workId: wCor.workId, attemptId: pAtt, consumed: [], items: [{ name: "doc", text: "draft v1" }], idempotencyKey: "w1-cor-p1" }, "s_builder");
    await rt.modules.tick();
    const rStep = (await tool("work_get", { workId: wCor.workId }, "s_reviewer")).steps.find((s: any) => s.id === "r");
    const targetRef = rStep.attempt.inputs[0].ref;
    await tool(
      "work_submit",
      {
        workId: wCor.workId,
        attemptId: rStep.current,
        consumed: [targetRef],
        changeRequests: [{ ref: targetRef, reason: "Needs fix" }],
        items: [{ name: "rep", text: "Found issue" }],
        idempotencyKey: "w1-cor-r1",
      },
      "s_reviewer",
    );
    const corView = await tool("work_get", { workId: wCor.workId }, "user");
    const corSel = corView.steps[0].correction?.correctionSelection;
    expect(corSel).toMatch(/^[a-f0-9]{32}$/);

    // Bump policyEpoch via room trust toggle (same work revision!) -> stale correctionSelection MUST be rejected!
    rt.modules.setRoomTrustTopology(roomId, "personal_team");
    await expect(
      tool("work_dispatch", {
        workId: wCor.workId,
        expectedRevision: corView.revision,
        stepId: "p",
        retryOf: pAtt,
        correctionSelection: corSel,
        reason: "Stale correction after epoch change",
        idempotencyKey: "w1-cor-stale",
      }),
    ).rejects.toThrow("correction_changed");
  });

  it("P1 a11y-check-UI-STEP-BADGE-MISMATCH: AuditProjection distinguishes not_submitted/cancelled/failed producers and waiting_upstream/not_started/in_review seats 1:1 with DAG", async () => {
    const { runtime: rt, tool } = await bootHttpServer();
    const roomId = "room_dev";

    // Manual dispatch plan so we can assert every transition accurately:
    const plan = await tool("plan_set", {
      roomId,
      objective: "Audit badge 1:1 alignment",
      autoDispatch: false,
      steps: [
        { id: "step_a", title: "Step A Producer", effect: "local", assignee: "s_builder", produces: ["artifact"] },
        { id: "step_b", title: "Step B Independent Reviewer", effect: "local", assignee: "s_reviewer", requireInputReview: true, inputs: [{ stepId: "step_a", item: "artifact", review: "target" }], produces: ["verdict"] },
      ],
      idempotencyKey: "w1-badge-plan",
    });

    // State 1: Step A not yet submitted -> consensus MUST be `not_submitted` (NOT `pending`), Step B MUST be `waiting_upstream`!
    const apBeforeSubmit = await tool("audit_projection", { workId: plan.workId });
    expect(apBeforeSubmit.candidates[0].consensus).toBe("not_submitted");
    expect(apBeforeSubmit.candidates[0].currentVerdicts[0].status).toBe("waiting_upstream");

    // State 2: Dispatch Step A, submit output, do NOT dispatch Step B yet -> consensus=`pending`, Step B=`not_started`!
    const dispA = await tool("work_dispatch", { workId: plan.workId, expectedRevision: 1, stepId: "step_a", idempotencyKey: "w1-badge-da" });
    await tool("work_submit", { workId: plan.workId, attemptId: dispA.attemptId, consumed: [], items: [{ name: "artifact", text: "real output" }], idempotencyKey: "w1-badge-sa" }, "s_builder");
    const apAfterSubmit = await tool("audit_projection", { workId: plan.workId });
    expect(apAfterSubmit.candidates[0].consensus).toBe("pending");
    expect(apAfterSubmit.candidates[0].currentVerdicts[0].status).toBe("not_started");

    // State 3: Dispatch Step B (delivery submitted) -> consensus=`pending`, Step B=`in_review`!
    await tool("work_dispatch", { workId: plan.workId, expectedRevision: 1, stepId: "step_b", idempotencyKey: "w1-badge-db" });
    const apInReview = await tool("audit_projection", { workId: plan.workId });
    expect(apInReview.candidates[0].consensus).toBe("pending");
    expect(apInReview.candidates[0].currentVerdicts[0].status).toBe("in_review");

    // State 4: Separate zero-output cancelled plan -> consensus=`cancelled`, Step B=`waiting_upstream`!
    const planCancel = await tool("plan_set", {
      roomId,
      objective: "Cancelled zero-output work",
      autoDispatch: false,
      steps: [
        { id: "step_a", title: "Cancelled Producer", effect: "local", assignee: "s_builder", produces: ["artifact"] },
        { id: "step_b", title: "Downstream Reviewer", effect: "local", assignee: "s_reviewer", requireInputReview: true, inputs: [{ stepId: "step_a", item: "artifact", review: "target" }], produces: ["verdict"] },
      ],
      idempotencyKey: "w1-badge-cancel-plan",
    });
    await tool("work_dispatch", { workId: planCancel.workId, expectedRevision: 1, stepId: "step_a", idempotencyKey: "w1-badge-cancel-da" });
    await tool("work_control", { workId: planCancel.workId, expectedRevision: 1, action: "cancel", reason: "Aborted before output", idempotencyKey: "w1-badge-cancel-ctl" });
    const apCancelled = await tool("audit_projection", { workId: planCancel.workId });
    expect(apCancelled.candidates[0].consensus).toBe("cancelled");
    expect(apCancelled.candidates[0].currentVerdicts[0].status).toBe("waiting_upstream");

    // Verify web UI source never mislabels `pending` as "进行中", skips all unsubmitted review seat statuses
    // before rendering `visibleSeatSummaries` conclusion hero cards, and uses reviewStepTitle on stale rows.
    const webDelivery = readFileSync(join(REPO_ROOT, "apps/web/src/workbench-delivery.ts"), "utf8");
    expect(webDelivery).not.toContain('pending: ["Pending", "进行中"]');
    expect(webDelivery).toContain('in_review: ["In review", "审阅中"]');
    expect(webDelivery).toContain('waiting_upstream: ["Waiting on upstream", "等待上游"]');
    expect(webDelivery).toContain('not_started: ["Not started", "未开始"]');
    expect(webDelivery).not.toContain('v.stale || v.status === "pending"');
    expect(webDelivery).toContain('!["confirmed", "changes_requested", "gap"].includes(v.status)');
    expect(webDelivery).toContain('if (status === "changes_requested")');
    expect(webDelivery).toContain('if (status === "gap")');
    expect(webDelivery).toContain("hv.reviewStepTitle || hv.reviewStepId");
    const contextCss = readFileSync(join(REPO_ROOT, "apps/web/src/context.css"), "utf8");
    expect(contextCss).toContain(".context-index .fallback-health-list");
    expect(contextCss).toContain(".context-index .fallback-health-row");
  });

  it("P1 a11y-check-MOBILE-390-RAIL-DRAWER-CLIP & P2 a11y-check-UI-FALLBACK-HIDDEN & P2 a11y-check-SHARED-BOUNDARY-VISIBILITY: enforces web UI source contracts", () => {
    // 1) Mobile 390px sidebar drawer MUST stay hidden with transition:none unless actively animated via .nav-animating.
    const protoCss = readFileSync(join(REPO_ROOT, "apps/web/src/prototype.css"), "utf8");
    const mobileBlock = protoCss.slice(protoCss.indexOf("@media (max-width: 900px)"));
    expect(mobileBlock).toContain("visibility: hidden;");
    expect(mobileBlock).toContain("pointer-events: none;");
    expect(mobileBlock).toContain("transition: none;");
    expect(mobileBlock).toContain(".app-shell.nav-animating .sidebar");
    const mainTs = readFileSync(join(REPO_ROOT, "apps/web/src/main.ts"), "utf8");
    expect(mainTs).toContain('shell.classList.add("nav-animating")');
    expect(mainTs).toContain('narrowNavigation.addEventListener("change", () => setNavOpen(false))');

    // 2) Fallback health card MUST sit outside collapsed `<details>`, strip `learning:` prefix,
    //    map all 10 canonical `model-roles.ts` keys, and explicitly distinguish switched vs blocked (`uncertain`).
    const learningTs = readFileSync(join(REPO_ROOT, "apps/web/src/learning.ts"), "utf8");
    const detailsIdx = learningTs.indexOf('<details class="learning-detail tech-details"');
    const fallbackMountIdx = learningTs.indexOf("${fallbackHealthHtml}");
    expect(fallbackMountIdx).toBeGreaterThan(0);
    expect(fallbackMountIdx).toBeLessThan(detailsIdx);
    expect(learningTs).toContain('key.replace(/^learning:/, "")');
    for (const canonicalRole of [
      "blind_draft",
      "verify",
      "memory_backfill",
      "memory_maintenance",
      "learning_evaluator",
      "learning_study",
      "review",
      "replay_judge",
      "adoption_reflection",
      "replay_execution",
    ]) {
      expect(learningTs).toContain(`${canonicalRole}:`);
    }
    expect(learningTs).toContain('data-fallback-state="${stateKind}"');
    expect(learningTs).toContain('f.reason === "uncertain"');
    expect(learningTs).toContain("已阻断自动切换");
    expect(learningTs).toContain("将在下次用户回合自动切回主模型");

    // 3) Shared boundary + external reader badge MUST live outside `.room-header > div:first-child` so 390px never clips it,
    //    MUST NOT expose engineering identifier "UserCard", and MUST be cleared & hidden on owner_required lock screen.
    const indexHtml = readFileSync(join(REPO_ROOT, "apps/web/index.html"), "utf8");
    const renderTs = readFileSync(join(REPO_ROOT, "apps/web/src/render.ts"), "utf8");
    const dataTs = readFileSync(join(REPO_ROOT, "apps/web/src/data.ts"), "utf8");
    expect(indexHtml).toContain('id="roomTrustBar"');
    expect(indexHtml).toContain('id="roomTrustBadge"');
    expect(renderTs).toContain("共享边界 · 含外部只读读者");
    expect(renderTs).toContain("Shared boundary · External reader");
    expect(renderTs).not.toContain("UserCard");
    expect(dataTs).toContain('"roomTrustBadge"');
    expect(dataTs).toContain('"roomTrustBar"');
    expect(dataTs).toContain('trustBadge.title = ""');
  });

  it("P1 W1-FIX-ux-check: readerCatalogRevision isolates unauthenticated callers and unrelated private rooms while tracking authorized memberships and active historyGrants", async () => {
    const { runtime: rt, api } = await bootHttpServer();
    const isolatedRoom = rt.bus.createRoom({
      id: "room_private_secret",
      title: "Secret Private Room",
      createdBy: "user",
    });
    const sharedRoom = rt.bus.createRoom({
      id: "room_granted_only",
      title: "Granted Room",
      createdBy: "user",
    });
    await rt.bus.send({
      conversationId: sharedRoom.id,
      senderId: "user",
      source: "user",
      target: { kind: "room", id: sharedRoom.id },
      text: "Seed message for historyGrant catalog check",
      idempotencyKey: "p1-01-seed-msg",
    });

    // Pair an isolated external reader (not a member of any room).
    const commitment = createHash("sha256").update("c".repeat(64)).digest("hex");
    const pairReq = await api("POST", "/api/pair/request", { commitment });
    expect(pairReq.status).toBe(200);
    const { code } = pairReq.json as { code: string };
    const confirmRes = await api("POST", "/api/owner/confirm-reader", { code, name: "Isolated Reader" });
    expect(confirmRes.status).toBe(200);
    const readerSid = (confirmRes.json as { sessionId: string }).sessionId;

    // 1) Unauthenticated `readerCatalogRevision(rt)` AND isolated `readerCatalogRevision(rt, readerSid)`
    //    MUST NOT change when an unrelated private room toggles `trustTopology`!
    const unauthBefore = readerCatalogRevision(rt);
    const readerBefore = readerCatalogRevision(rt, readerSid);
    rt.modules.setRoomTrustTopology(isolatedRoom.id, "personal_team");
    expect(readerCatalogRevision(rt)).toBe(unauthBefore);
    expect(readerCatalogRevision(rt, readerSid)).toBe(readerBefore);
    rt.modules.setRoomTrustTopology(isolatedRoom.id, "shared_boundary");
    expect(readerCatalogRevision(rt)).toBe(unauthBefore);
    expect(readerCatalogRevision(rt, readerSid)).toBe(readerBefore);

    // 2) Granting an active `historyGrant` on `sharedRoom` brings `sharedRoom` into `readerSid`'s revision,
    //    while `isolatedRoom` toggles STILL MUST NOT change `readerSid`'s revision, and revoking restores it!
    const sel = { source: sharedRoom.id, recipient: readerSid, objective: "Authorized reader handoff", all: true };
    const prev = (await rt.modules.call("user", "keelbay_context_preview", sel)) as { preview: string };
    const grant = (await rt.modules.call("user", "keelbay_context_grant", {
      selection: sel,
      preview: prev.preview,
      idempotencyKey: "p1-01-grant",
    })) as { id: string };
    const readerWithGrant = readerCatalogRevision(rt, readerSid);
    expect(readerWithGrant).not.toBe(readerBefore);
    expect(readerCatalogRevision(rt)).toBe(unauthBefore);
    rt.modules.setRoomTrustTopology(isolatedRoom.id, "personal_team");
    expect(readerCatalogRevision(rt, readerSid)).toBe(readerWithGrant);
    await rt.modules.call("user", "keelbay_context_revoke", { grantId: grant.id });
    expect(readerCatalogRevision(rt, readerSid)).toBe(readerBefore);
  });
});
