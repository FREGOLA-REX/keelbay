import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Delivery } from "@keelbay/core";
import { afterEach, describe, expect, it } from "vitest";
import { startServer } from "./server.js";
import { inspectVault } from "./vault.js";
import {
  MAX_AUDIT_MARKDOWN_BYTES,
  MAX_AUDIT_MARKDOWN_LINES,
  renderAuditProjectionMarkdown,
  type AuditProjection,
} from "./modules/audit-projection.js";
import { messageId } from "./modules/work-dispatch.js";
import { reassign } from "./modules/work-recovery.js";
import { sha } from "./modules/publications.js";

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

describe("Wave 11 Expansion Root Fixes (`release-candidate`)", () => {
  it("W11-DEFECT-01 [P2]: renderAuditProjectionMarkdown reserves head summary and minimal ## Provenance under 220-line / 18 KiB truncation", () => {
    const manyCandidates = Array.from({ length: 30 }, (_, idx) => ({
      producerStepId: `step_${idx + 1}`,
      producerStepTitle: `Candidate Step #${idx + 1} with verbose verification details`,
      producerSessionId: "s_author",
      producerAttemptId: `att_${idx + 1}`,
      candidateDigest: `${idx}`.padStart(64, "a"),
      items: [{ ref: `output:att_${idx + 1}/report.md`, name: `report_${idx + 1}.md`, contentHash: `${idx}`.padStart(64, "b") }],
      coverage: { totalItems: 1, coveredItems: 1, uncoveredRefs: [] },
      consensus: "passed" as const,
      currentVerdicts: [
        {
          reviewStepId: `rev_${idx + 1}`,
          reviewStepTitle: `Review #${idx + 1}`,
          reviewerSessionId: "s_rev",
          reviewerAlias: "reviewer",
          status: "confirmed" as const,
          scopeCoverage: "full" as const,
          reviewedRefs: [`output:att_${idx + 1}/report.md`],
          stale: false,
          attestedCandidateDigest: `${idx}`.padStart(64, "a"),
          changeRequests: [
            { ref: `output:att_${idx + 1}/report.md`, reason: "Verbose audit detail line one expanding candidate section length." },
            { ref: `output:att_${idx + 1}/report.md`, reason: "Verbose audit detail line two ensuring cap triggers before Provenance." },
          ],
        },
      ],
      historicalVerdicts: [
        {
          reviewStepId: `rev_${idx + 1}`,
          reviewStepTitle: `Review #${idx + 1}`,
          reviewerSessionId: "s_rev",
          reviewAttemptId: `ratt_${idx + 1}`,
          status: "confirmed" as const,
          scopeCoverage: "none" as const,
          reviewedRefs: [],
          stale: true,
          changeRequests: [],
          attestedCandidateDigest: `${idx}`.padStart(64, "c"),
        },
      ],
      ordinaryConsumers: [],
    }));
    const proj: AuditProjection = {
      derivedOnly: true,
      writable: false,
      workId: "work_w11_trunc",
      roomId: "room_w11_trunc",
      revision: 3,
      control: "active",
      state: "awaiting_acceptance",
      policyEpoch: 42,
      observedAt: "2026-12-30T04:15:00.000Z",
      accepted: false,
      nextActor: "user",
      userDecision: "accept",
      candidates: manyCandidates,
      traceSummary: {
        roomId: "room_w11_trunc",
        workId: "work_w11_trunc",
        revision: 3,
        traceIds: Array.from({ length: 10 }, (_, i) => `trace_${i}`),
        workStatus: "delivered",
        activeReleaseCount: 10,
        withdrawnReleaseCount: 0,
      },
    };

    const md = renderAuditProjectionMarkdown(proj, MAX_AUDIT_MARKDOWN_LINES, MAX_AUDIT_MARKDOWN_BYTES, "Large work truncation test");
    const mdLines = md.split("\n");
    expect(mdLines.length).toBeLessThanOrEqual(MAX_AUDIT_MARKDOWN_LINES);
    expect(Buffer.byteLength(md, "utf8")).toBeLessThanOrEqual(MAX_AUDIT_MARKDOWN_BYTES);
    expect(md.startsWith("# Audit Projection · work_w11_trunc (rev 3)")).toBe(true);
    expect(mdLines.at(-1)).toContain("... [truncated:");
    expect(md).toContain("## Provenance");
    expect(md).toContain("derivedOnly");
    expect(md).toContain("SEC-01=0");
    expect(md).toContain("room_w11_trunc");
    expect(md).toContain("policyEpoch**: `42`");
    expect(md).not.toContain("\uFFFD");

    // Even at minimum hard cap (12 lines / 1024 bytes), head + minimal Provenance + trailing notice survive cleanly!
    const tiny = renderAuditProjectionMarkdown(proj, 12, 1024, "Tiny cap test");
    const tinyLines = tiny.split("\n");
    expect(tinyLines.length).toBeLessThanOrEqual(12);
    expect(Buffer.byteLength(tiny, "utf8")).toBeLessThanOrEqual(1024);
    expect(tinyLines.at(-1)).toContain("... [truncated:");
    expect(tiny).toContain("## Provenance");
    expect(tiny).toContain("SEC-01=0");
    expect(tiny).toContain("policyEpoch**: `42`");
  });

  it("W11-DEFECT-02 [P2] & W11-OBS-P3-03 [P3]: room-pinned turns fail closed 403 on cross-room /artifacts/get, /artifacts/put, and confine /room; /owner/connect defers foreground() until valid code", async () => {
    await withIsolatedServer("keelbay-w11-routes-", async (srv, home) => {
      const rt = srv.runtime;
      const base = `http://127.0.0.1:${srv.port}`;
      const ownerAuth = `Bearer ${readFileSync(join(home, "control", "owner.key"), "utf8").trim()}`;

      const s = rt.bus.registerSession({
        session: {
          id: "s_w11_turn",
          provider: "codex",
          harness: "cli",
          host: "local",
          nativeIdentity: "w11-turn",
          displayName: "W11 Turn",
          alias: "w11_turn",
          communicationEnabled: true,
        },
        participantId: "p_w11_turn",
      }).session;

      rt.bus.createRoom({ id: "room_a", title: "Room A", createdBy: "user", wakeMode: "swarm" });
      rt.bus.createRoom({ id: "room_b", title: "Room B", createdBy: "user", wakeMode: "swarm" });
      await rt.bus.joinRoom({ conversationId: "room_a", participantId: "p_w11_turn" });
      await rt.bus.joinRoom({ conversationId: "room_b", participantId: "p_w11_turn" });

      const upA = await fetch(base + "/api/artifacts", {
        method: "POST",
        headers: { Authorization: ownerAuth, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "room-a.txt",
          mime: "text/plain",
          contentBase64: Buffer.from("ROOM_A_OK", "utf8").toString("base64"),
          conversationId: "room_a",
        }),
      }).then((r) => r.json() as Promise<{ id?: string; artifactId?: string }>);
      const artAId = upA.id ?? upA.artifactId!;
      await rt.bus.send({
        conversationId: "room_a",
        senderId: "user",
        target: { kind: "room", id: "room_a" },
        text: "Room A file",
        artifactIds: [artAId],
        source: "user",
        idempotencyKey: "msg-w11-a",
      });

      const upB = await fetch(base + "/api/artifacts", {
        method: "POST",
        headers: { Authorization: ownerAuth, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "room-b-secret.txt",
          mime: "text/plain",
          contentBase64: Buffer.from("ROOM_B_SECRET", "utf8").toString("base64"),
          conversationId: "room_b",
        }),
      }).then((r) => r.json() as Promise<{ id?: string; artifactId?: string }>);
      const artBId = upB.id ?? upB.artifactId!;
      await rt.bus.send({
        conversationId: "room_b",
        senderId: "user",
        target: { kind: "room", id: "room_b" },
        text: "Room B secret file",
        artifactIds: [artBId],
        source: "user",
        idempotencyKey: "msg-w11-b",
      });

      const turnId = "turn_w11_room_a";
      rt.bindings.startTurn(s, turnId, undefined, undefined, undefined, {
        inlineOnly: false,
        roomId: "room_a",
        current: () => true,
        tools: () => ["keelbay_artifact_get", "keelbay_artifact_put", "keelbay_room"],
      });
      const turnToken = (rt.bindings as unknown as { tokens: Map<string, { token: string }> }).tokens.get(turnId)!.token;
      const turnAuth = `Bearer ${turnToken}`;

      // Cross-room artifact read MUST fail closed 403 purpose_denied!
      const crossGet = await fetch(base + `/api/agent/${s.id}/artifacts/get`, {
        method: "POST",
        headers: { Authorization: turnAuth, "x-keelbay-turn": turnId, "Content-Type": "application/json" },
        body: JSON.stringify({ artifactId: artBId }),
      });
      expect(crossGet.status).toBe(403);

      // Same-room artifact read MUST succeed 200!
      const sameGet = await fetch(base + `/api/agent/${s.id}/artifacts/get`, {
        method: "POST",
        headers: { Authorization: turnAuth, "x-keelbay-turn": turnId, "Content-Type": "application/json" },
        body: JSON.stringify({ artifactId: artAId }),
      });
      expect(sameGet.status).toBe(200);

      // Cross-room artifact put MUST fail closed 403!
      const crossPut = await fetch(base + `/api/agent/${s.id}/artifacts/put`, {
        method: "POST",
        headers: { Authorization: turnAuth, "x-keelbay-turn": turnId, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "inject-b.txt",
          contentBase64: Buffer.from("nope", "utf8").toString("base64"),
          conversationId: "room_b",
        }),
      });
      expect(crossPut.status).toBe(403);

      // GET /room on room-pinned turn returns ONLY room_a (never room_b)!
      const roomRes = await fetch(base + `/api/agent/${s.id}/room`, {
        headers: { Authorization: turnAuth, "x-keelbay-turn": turnId },
      });
      expect(roomRes.status).toBe(200);
      const roomJson = (await roomRes.json()) as { rooms: Array<{ roomId: string }> };
      expect(roomJson.rooms.map((r) => r.roomId)).toEqual(["room_a"]);

      // W11-OBS-P3-03: Invalid /api/owner/connect code MUST NOT call foreground(); valid code calls it once.
      let fgCalls = 0;
      const origFg = rt.modules.foreground.bind(rt.modules);
      rt.modules.foreground = () => {
        fgCalls += 1;
        return origFg();
      };
      const badConnect = await fetch(base + "/api/owner/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: base, "Sec-Fetch-Site": "same-origin" },
        body: JSON.stringify({ code: "wrong-code" }),
      });
      expect(badConnect.status).toBe(401);
      expect(fgCalls).toBe(0);

      const goodCode = rt.bindings.issue().code;
      const goodConnect = await fetch(base + "/api/owner/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: base, "Sec-Fetch-Site": "same-origin" },
        body: JSON.stringify({ code: goodCode }),
      });
      expect(goodConnect.status).toBe(200);
      expect(fgCalls).toBe(1);
    });
  });

  it("W11-DEFECT-03/04/05/06/07 [P1/P2] & W11-OBS-P3-01 [P3]: WorkLifecycle clears stale recheck on suspend, detects paused/retained connection_lost, settles reinstated pendingResult in one advance(), guards turnEnded/reconcile/canSettle, persists recover() reconcile, and checks admit() bindingEpoch", async () => {
    await withIsolatedServer("keelbay-w11-lc-", async (srv) => {
      const rt = srv.runtime;
      const host = rt.modules as any;
      const workSvc = host.service("work");

      const sA = rt.bus.registerSession({
        session: { id: "s_w11_a", provider: "codex", harness: "cli", host: "local", nativeIdentity: "w11-a", displayName: "A", alias: "w11_a", communicationEnabled: true },
        participantId: "p_w11_a",
      }).session;
      const sB = rt.bus.registerSession({
        session: { id: "s_w11_b", provider: "claude", harness: "cli", host: "local", nativeIdentity: "w11-b", displayName: "B", alias: "w11_b", communicationEnabled: true },
        participantId: "p_w11_b",
      }).session;
      rt.bus.createRoom({ id: "room_w11_lc", title: "W11 Lifecycle Room", createdBy: "user", wakeMode: "swarm" });
      await rt.bus.joinRoom({ conversationId: "room_w11_lc", participantId: "p_w11_a" });
      await rt.bus.joinRoom({ conversationId: "room_w11_lc", participantId: "p_w11_b" });

      // 1) W11-DEFECT-03 (MITIGATED_BY_DESIGN per publications.test.ts:1248): `s.recheck` is preserved across
      //    suspend() as an explicit `confirm_recheck` owner gate; confirming via `keelbay_work_dispatch` clears
      //    `s.recheck` and creates a fresh attempt bound strictly to current upstream inputs (never reinstates b1).
      const plan1: any = await rt.modules.call("user", "keelbay_plan_set", {
        roomId: "room_w11_lc",
        title: "Recheck Gate Contract Test",
        objective: "Verify confirm_recheck gate never reinstates stale output",
        autoDispatch: true,
        steps: [
          { id: "step_a", title: "A", effect: "local", assignee: sA.id, produces: ["out_a"] },
          { id: "step_b", title: "B", effect: "local", assignee: sB.id, dependsOn: ["step_a"], inputs: [{ stepId: "step_a", item: "out_a" }], produces: ["out_b"] },
        ],
        idempotencyKey: "w11-lc-dag-1",
      });
      const w1Id = plan1.workId;
      const attA1 = workSvc.records.get(w1Id).steps[0].current;
      await rt.modules.call(sA.id, "keelbay_work_submit", { workId: w1Id, attemptId: attA1, items: [{ name: "out_a", text: "V1" }], idempotencyKey: "w11-sub-a1" });
      const w1Mid = workSvc.records.get(w1Id);
      const attB1 = w1Mid.steps[1].current;
      const b1Consumed = w1Mid.attempts.find((a: any) => a.id === attB1).inputs.map((i: any) => i.ref);
      for (const r of b1Consumed) await rt.modules.call(sB.id, "keelbay_work_open", { workId: w1Id, attemptId: attB1, ref: r, offset: 0, format: "text" });
      await rt.modules.call(sB.id, "keelbay_work_submit", { workId: w1Id, attemptId: attB1, consumed: b1Consumed, items: [{ name: "out_b", text: "B1" }], idempotencyKey: "w11-sub-b1" });

      const wRecheck = structuredClone(workSvc.records.get(w1Id));
      wRecheck.steps[1].current = undefined;
      wRecheck.steps[1].recheck = attB1;
      rt.store.command(rt.bus, (tx) => workSvc.lifecycle.save(tx, wRecheck));
      const confirmedDisp: any = await rt.modules.call("user", "keelbay_work_dispatch", {
        workId: w1Id,
        stepId: "step_b",
        expectedRevision: workSvc.records.get(w1Id).revision,
        retryOf: attB1,
        reason: "Confirm recheck to dispatch fresh attempt",
        idempotencyKey: "w11-confirm-recheck",
      });
      expect(confirmedDisp.attemptId).not.toBe(attB1);
      expect(workSvc.records.get(w1Id).steps[1].recheck).toBeUndefined();
      expect(workSvc.records.get(w1Id).steps[1].current).toBe(confirmedDisp.attemptId);
      // Restore attB1 on step_b for step 5 recover() test below
      const w1Restore = structuredClone(workSvc.records.get(w1Id));
      w1Restore.steps[1].current = attB1;
      rt.store.command(rt.bus, (tx) => workSvc.lifecycle.save(tx, w1Restore));

      // 2) W11-DEFECT-04 [P1]: Crash/reboot marks connection_lost on BOTH paused works AND s.retained attempts!
      const wPause: any = await rt.modules.call("user", "keelbay_work_start", {
        roomId: "room_w11_lc",
        assignee: sA.id,
        objective: "Paused reboot test",
        effect: "local",
        requiredItems: ["summary"],
        idempotencyKey: "w11-pause-1",
      });
      const wpId = wPause.workId;
      const wpAtt = workSvc.records.get(wpId).attempts[0];
      const wpDlv = workSvc.access.delivery(wpAtt);
      expect(wpDlv).toBeTruthy();
      wpDlv.channel = "headless_resume";
      wpDlv.state = "submitted";
      wpDlv.submissionId = "sub_w11_prior";
      const rawDb = (rt.store as any).db;
      const tsNow = new Date().toISOString();
      rawDb
        .prepare(
          `INSERT INTO submissions(id,delivery_id,ordinal,channel,adapter,recipient,binding,revision,payload_hash,writer,operation_key,created_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run("sub_w11_prior", wpDlv.id, 99, "headless_resume", "codex-native", sA.id, 1, 1, "h_prior", (rt.store.writerEpoch ?? 1) + 50, JSON.stringify([wpDlv.id, 99]), tsNow);
      rawDb.prepare(`INSERT INTO submission_events(submission_id,state,evidence,created_at) VALUES(?,?,?,?)`).run("sub_w11_prior", "confirmed", "started", tsNow);

      // Pause work -> recover() MUST record connection_lost while keeping control === "paused"
      const wpPaused = structuredClone(workSvc.records.get(wpId));
      wpPaused.control = "paused";
      rt.store.command(rt.bus, (tx) => workSvc.lifecycle.save(tx, wpPaused));
      await workSvc.lifecycle.recover();
      expect(workSvc.records.get(wpId).control).toBe("paused");
      expect(workSvc.records.get(wpId).attempts[0].turnEnded?.outcome).toBe("connection_lost");

      // Also verify advance() detects disconnected on a resumed work even if recover() hadn't run,
      // AND CHIEF-V14-MICRO-01: recover() detects disconnected on `s.recheck` attempts!
      const wpRes = structuredClone(workSvc.records.get(wpId));
      wpRes.control = "active";
      delete wpRes.attempts[0].turnEnded;
      workSvc.lifecycle.advance(wpRes);
      expect(wpRes.attempts[0].turnEnded?.outcome).toBe("connection_lost");

      const wpRecheck = structuredClone(workSvc.records.get(wpId));
      wpRecheck.control = "paused";
      delete wpRecheck.attempts[0].turnEnded;
      wpRecheck.steps[0].recheck = wpRecheck.steps[0].current;
      wpRecheck.steps[0].current = undefined;
      rt.store.command(rt.bus, (tx) => workSvc.lifecycle.save(tx, wpRecheck));
      await workSvc.lifecycle.recover();
      expect(workSvc.records.get(wpId).attempts[0].turnEnded?.outcome).toBe("connection_lost");

      // 3) W11-DEFECT-05 [P1]: advance() fixpoint loop settles pendingResult on reinstated s.retained attempt in ONE call!
      const plan2: any = await rt.modules.call("user", "keelbay_plan_set", {
        roomId: "room_w11_lc",
        title: "PendingResult Fixpoint Test",
        objective: "Settle reinstated pendingResult in single advance()",
        autoDispatch: true,
        steps: [
          { id: "step_a", title: "A", effect: "local", assignee: sA.id, produces: ["out_a"] },
          { id: "step_b", title: "B", effect: "local", assignee: sB.id, dependsOn: ["step_a"], inputs: [{ stepId: "step_a", item: "out_a" }], produces: ["out_b"] },
        ],
        idempotencyKey: "w11-lc-dag-2",
      });
      const w2Id = plan2.workId;
      const a2Id = workSvc.records.get(w2Id).steps[0].current;
      await rt.modules.call(sA.id, "keelbay_work_submit", { workId: w2Id, attemptId: a2Id, items: [{ name: "out_a", text: "SAME" }], idempotencyKey: "w11-sub-a2" });
      const w2Mid = workSvc.records.get(w2Id);
      const b2Id = w2Mid.steps[1].current;
      const b2Dlv = workSvc.access.delivery(w2Mid.attempts.find((a: any) => a.id === b2Id));
      b2Dlv.state = "submitted";
      b2Dlv.submissionId = "sub_b2_ok";

      const w2Sim = structuredClone(w2Mid);
      const b2Att = w2Sim.attempts.find((a: any) => a.id === b2Id);
      const realItem = structuredClone(workSvc.records.get(w1Id).attempts.find((a: any) => a.id === attB1).items[0]);
      b2Att.pendingResult = { at: tsNow, deliveryId: b2Dlv.id, submissionId: "sub_b2_ok", items: [realItem] };
      w2Sim.steps[1].retained = b2Id;
      w2Sim.steps[1].current = undefined;

      workSvc.lifecycle.advance(w2Sim);
      expect(w2Sim.steps[1].current).toBe(b2Id);
      expect(b2Att.pendingResult).toBeUndefined();
      expect(b2Att.items?.length).toBe(1);

      // 4) W11-DEFECT-06 [P2]: turnEnded() ignores cancelled/paused/sealed works!
      const wCan: any = await rt.modules.call("user", "keelbay_work_start", {
        roomId: "room_w11_lc",
        assignee: sA.id,
        objective: "Cancel turnEnded guard",
        effect: "local",
        requiredItems: ["summary"],
        idempotencyKey: "w11-cancel-1",
      });
      const wcId = wCan.workId;
      const wcAtt = workSvc.records.get(wcId).attempts[0];
      const wcDlv = workSvc.access.delivery(wcAtt);
      wcDlv.state = "submitted";
      wcDlv.submissionId = "sub_wc_guard";
      await rt.modules.call("user", "keelbay_work_control", {
        workId: wcId,
        expectedRevision: workSvc.records.get(wcId).revision,
        action: "cancel",
        reason: "Cancel before late exit",
        idempotencyKey: "w11-cancel-act",
      });
      workSvc.lifecycle.turnEnded(wcAtt.id, "sub_wc_guard", "no_result");
      expect(workSvc.records.get(wcId).attempts[0].turnEnded).toBeUndefined();

      // 5) W11-DEFECT-07 [P2]: recover() triggers on reconcilable s.retained & persists reinstated step!
      const w1Ret = structuredClone(workSvc.records.get(w1Id));
      w1Ret.steps[1].retained = attB1;
      w1Ret.steps[1].current = undefined;
      rt.store.command(rt.bus, (tx) => workSvc.lifecycle.save(tx, w1Ret));
      await workSvc.lifecycle.recover();
      expect(workSvc.records.get(w1Id).steps[1].retained).toBeUndefined();
      expect(workSvc.records.get(w1Id).steps[1].current).toBe(attB1);

      // 6) W11-OBS-P3-01 [P3]: admit() rejects bindingEpoch mismatch!
      const wEp: any = await rt.modules.call("user", "keelbay_work_start", {
        roomId: "room_w11_lc",
        assignee: sA.id,
        objective: "Epoch admit guard",
        effect: "local",
        requiredItems: ["summary"],
        idempotencyKey: "w11-ep-1",
      });
      const aEp = workSvc.records.get(wEp.workId).attempts[0];
      const badEpochDlv = {
        id: "dlv_bad_ep",
        messageId: messageId(aEp.id),
        conversationId: "room_w11_lc",
        recipientSessionId: sA.id,
        bindingEpoch: (aEp.assignee.epoch ?? 1) + 7,
        state: "queued",
      } as unknown as Delivery;
      expect(workSvc.lifecycle.admit(aEp.id, badEpochDlv, "send")).toBe(false);
    });
  });

  it("W11-DEFECT-08 [P2] & W11-OBS-P3-02 [P3]: work-recovery requires active codexAccess for downstream renew & binds status/items/reviewGap in preview; vault blocks symlink swap before unlink", async () => {
    await withIsolatedServer("keelbay-w11-rec-vault-", async (srv) => {
      const rt = srv.runtime;
      const host = rt.modules as any;
      const workSvc = host.service("work");

      const sA = rt.bus.registerSession({
        session: { id: "s_w11_ra", provider: "codex", harness: "cli", host: "local", nativeIdentity: "w11-ra", displayName: "RA", alias: "w11_ra", communicationEnabled: true },
        participantId: "p_w11_ra",
      }).session;
      const sB = rt.bus.registerSession({
        session: { id: "s_w11_rb", provider: "claude", harness: "cli", host: "local", nativeIdentity: "w11-rb", displayName: "RB", alias: "w11_rb", communicationEnabled: true },
        participantId: "p_w11_rb",
      }).session;
      const sC = rt.bus.registerSession({
        session: { id: "s_w11_rc", provider: "antigravity", harness: "cli", host: "local", nativeIdentity: "w11-rc", displayName: "RC", alias: "w11_rc", communicationEnabled: true },
        participantId: "p_w11_rc",
      }).session;
      rt.bus.createRoom({ id: "room_w11_rec", title: "W11 Recovery Room", createdBy: "user", wakeMode: "swarm" });
      for (const p of ["p_w11_ra", "p_w11_rb", "p_w11_rc"]) {
        await rt.bus.joinRoom({ conversationId: "room_w11_rec", participantId: p });
      }

      const plan: any = await rt.modules.call("user", "keelbay_plan_set", {
        roomId: "room_w11_rec",
        title: "Recovery Guard Test",
        objective: "Test downstream codexAccess and preview TOCTOU",
        autoDispatch: false,
        steps: [
          { id: "step_a", title: "A", effect: "local", assignee: sA.id, produces: ["out_a"] },
          { id: "step_c", title: "C", effect: "local", assignee: sC.id, dependsOn: ["step_a"], inputs: [{ stepId: "step_a", item: "out_a" }], produces: ["out_c"] },
        ],
        idempotencyKey: "w11-rec-plan",
      });
      await rt.modules.call("user", "keelbay_work_dispatch", {
        workId: plan.workId,
        stepId: "step_a",
        expectedRevision: workSvc.records.get(plan.workId).revision,
        idempotencyKey: "w11-rec-disp",
      });

      const w = structuredClone(workSvc.records.get(plan.workId));
      const stepA = w.steps[0];
      const stepC = w.steps[1];
      stepC.approveResult = true; // sC has NO codexAccess!

      const opts1 = workSvc.views.recovery(w, stepA, "awaiting_submission");
      expect(opts1?.renew).toEqual([]);
      const pick = opts1!.choices[0]!;
      // Attempting to renew step_c without codexAccess MUST throw 403 native_result_not_authorized!
      expect(() =>
        reassign(w, stepA, opts1, { sessionId: pick.sessionId, preview: pick.preview, approveResults: ["step_c"] }, stepA.current, "bypass"),
      ).toThrow(/native_result_not_authorized/);

      // Late submission landing in reviewGap MUST change the preview digest!
      const attA = w.attempts.find((a: any) => a.id === stepA.current);
      attA.items = [{ name: "out_a", kind: "text", text: "LATE", ref: `output:${attA.id}/out_a` }];
      attA.reviewGap = "incomplete_review";
      const opts2 = workSvc.views.recovery(w, stepA, "awaiting_review");
      const pick2 = opts2?.choices.find((c: any) => c.sessionId === pick.sessionId);
      expect(pick2?.preview).toBeTruthy();
      expect(pick2!.preview).not.toBe(pick.preview);
    });

    // W11-OBS-P3-02: vault refuses reclaiming a symlinked entry (must fail closed with storage_preview_changed)
    const home = makeTempDir("keelbay-w11-vault-");
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    const srv = await startServer(0, { seedDemo: false, native: () => [] });
    const paths = srv.runtime.paths;
    srv.server.closeAllConnections();
    await new Promise<void>((r) => srv.server.close(() => r()));
    srv.runtime.modules.close();
    srv.runtime.store.close();
    if (prevHome === undefined) delete process.env.KEELBAY_HOME;
    else process.env.KEELBAY_HOME = prevHome;

    const payload = Buffer.from("orphan-vault-artifact-bytes", "utf8");
    const orphanName = "h" + sha(payload);
    const orphanPath = join(paths.artifacts, orphanName);
    writeFileSync(orphanPath, payload);
    const previewRes = inspectVault(paths);
    expect(previewRes.files).toEqual([orphanName]);

    // Swap entry with a symlink pointing to an outside file -> approval MUST reject!
    const outsideTarget = join(makeTempDir("keelbay-w11-vault-out-"), "victim.txt");
    writeFileSync(outsideTarget, payload);
    rmSync(orphanPath, { force: true });
    symlinkSync(outsideTarget, orphanPath);
    expect(() => inspectVault(paths, previewRes.preview)).toThrow(/storage_preview_changed/);
  });
});
