/**
 * Wave 18 Expansion Root-Fix Closure Tests:
 * - W18-DEFECT-01 [P2]: `vault.ts` `vaultBlobName()` normalizes `h<64hex>`, bare `<64hex>`, and
 *   `sha256:<64hex>` idempotently across `artifacts`, `work.releases`, and `work` attempts so
 *   `inspectVault()` never double-prefixes `"h"` (`"hh..."`) or deletes live blobs with aliased `storageKey`.
 * - W18-DEFECT-02 [P2]: `WorkDispatch.stage()` spares a queued/held step receipt while a clarification
 *   question is open (or its answer is not yet submitted), relying on `attempts()` + `admit()` to block
 *   premature wake, so if a room boundary/access change invalidates the question before delivery,
 *   `recover()`/`flushPending()` cleanly wakes the coordinator across restarts while an already-delivered
 *   `receipt_answer` cleanly retires the superseded receipt with zero duplicate wakes.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { storeArtifact } from "./artifacts.js";
import type { Work } from "./modules/model.js";
import { answerRef, currentQuestion } from "./modules/work-clarification.js";
import { messageId, returnRef } from "./modules/work-dispatch.js";
import type { WorkService } from "./modules/work.js";
import { startServer } from "./server.js";
import { inspectVault, vaultBlobName } from "./vault.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface WorkServiceInternal extends WorkService {
  get(workId: string): Work | undefined;
}

describe("Keelbay Wave 18 Expansion Root-Fix Closure (release-candidate)", () => {
  it("W18-DEFECT-01 [P2]: vaultBlobName() normalizes hash formats idempotently and inspectVault() preserves live aliased-storageKey blobs while reclaiming true orphans", async () => {
    const bareHex = "a".repeat(64);
    expect(vaultBlobName(bareHex)).toBe("h" + bareHex);
    expect(vaultBlobName("h" + bareHex)).toBe("h" + bareHex);
    expect(vaultBlobName("sha256:" + bareHex)).toBe("h" + bareHex);
    expect(vaultBlobName("  H" + bareHex.toUpperCase() + "  ")).toBe("h" + bareHex);
    expect(vaultBlobName("hh" + bareHex)).toBeUndefined();
    expect(vaultBlobName("../" + bareHex)).toBeUndefined();
    expect(vaultBlobName("h1234")).toBeUndefined();
    expect(vaultBlobName(null)).toBeUndefined();

    const home = makeTempDir("keelbay-w18-vault-");
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    const srv = await startServer(0, { seedDemo: false, native: () => [], semantic: false, intelligenceDisabled: true });
    const paths = srv.runtime.paths;

    const liveBytes = Buffer.from("LIVE_W18_VAULT_PROTECTED_CONTENT");
    const saved = storeArtifact(srv.runtime, {
      name: "protected-spec.md",
      mime: "text/markdown",
      content: liveBytes,
    });
    expect(saved.hash.startsWith("h")).toBe(true);
    const liveBlobPath = join(paths.artifacts, saved.hash);
    expect(existsSync(liveBlobPath)).toBe(true);

    // Close daemon cleanly before mutating SQLite row to simulate a legacy/aliased `storageKey`
    srv.runtime.persist();
    srv.server.closeAllConnections();
    await new Promise<void>((r) => srv.server.close(() => r()));
    srv.runtime.modules.close();
    srv.runtime.store.close();
    if (prevHome === undefined) delete process.env.KEELBAY_HOME;
    else process.env.KEELBAY_HOME = prevHome;

    const db = new DatabaseSync(paths.db);
    try {
      const row = db.prepare("SELECT json FROM artifacts WHERE id = ?").get(saved.id) as { json: string };
      const parsed = JSON.parse(row.json) as Record<string, unknown>;
      parsed.storageKey = "legacy_alias_storage_key";
      db.prepare("UPDATE artifacts SET json = ? WHERE id = ?").run(JSON.stringify(parsed), saved.id);
    } finally {
      db.close();
    }

    // Write one genuine unreferenced orphan blob alongside the live aliased-storageKey blob
    const orphanBytes = Buffer.from("TRUE_ORPHAN_BLOB_W18");
    const orphanName = "h" + createHash("sha256").update(orphanBytes).digest("hex");
    const orphanPath = join(paths.artifacts, orphanName);
    writeFileSync(orphanPath, orphanBytes, { mode: 0o600 });

    const preview = inspectVault(paths);
    expect(preview.files).not.toContain(saved.hash);
    expect(preview.files).toContain(orphanName);

    const reclaimed = inspectVault(paths, preview.preview);
    expect(reclaimed.reclaimed).toBe(true);
    expect(reclaimed.files).toEqual([orphanName]);
    expect(existsSync(liveBlobPath)).toBe(true);
    expect(existsSync(orphanPath)).toBe(false);
  });

  it("W18-DEFECT-02 [P2]: queued receipt survives clarification question invalidation across daemon restart without premature or duplicate coordinator wakes", async () => {
    const home = makeTempDir("keelbay-w18-dispatch-");
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;

    const boot = () =>
      startServer(0, { seedDemo: false, native: () => [], semantic: false, intelligenceDisabled: true });

    let srv = await boot();
    let workId = "";
    let receiptMsgId = "";
    let leadId = "";
    try {
      const rt = srv.runtime;
      const workSvc = rt.modules.service<WorkServiceInternal>("work")!;
      const register = (id: string, pid: string, alias: string) =>
        rt.bus.registerSession({
          session: {
            id,
            provider: "codex",
            harness: "cli",
            host: "local",
            nativeIdentity: `w18-${id}`,
            displayName: alias,
            alias,
            communicationEnabled: true,
          },
          participantId: pid,
        }).session;

      const lead = register("s_w18_lead", "p_w18_lead", "w18_lead");
      leadId = lead.id;
      const worker1 = register("s_w18_w1", "p_w18_w1", "w18_w1");
      const worker2 = register("s_w18_w2", "p_w18_w2", "w18_w2");

      rt.bus.createRoom({ id: "room_w18_disp", title: "W18 Dispatch Room", createdBy: "user", wakeMode: "swarm" });
      for (const pid of ["p_w18_lead", "p_w18_w1", "p_w18_w2"]) {
        await rt.bus.joinRoom({ conversationId: "room_w18_disp", participantId: pid });
      }
      rt.modules.authorize({
        expectedRevision: rt.modules.roomRevision("room_w18_disp"),
        roomId: "room_w18_disp",
        sessionId: lead.id,
        delegate: true,
        auto: true,
        accept: true,
      });

      const plan = (await rt.modules.call(lead.id, "keelbay_plan_set", {
        roomId: "room_w18_disp",
        title: "W18 Clarification Invalidation Recovery",
        objective: "Verify queued receipt recovers after clarification question invalidation",
        autoDispatch: true,
        steps: [
          { id: "base", title: "Base", effect: "local", assignee: worker1.id, produces: ["contract"], requireReview: true },
          {
            id: "audit",
            title: "Audit",
            effect: "local",
            assignee: worker2.id,
            produces: ["review"],
            inputs: [{ stepId: "base", item: "contract" }],
          },
        ],
        idempotencyKey: "w18-disp-plan",
      })) as { workId: string };
      workId = plan.workId;

      // Mark coordinator busy (`running`) BEFORE worker submits so `memory-bus` genuinely
      // queues `msg_module_receipt_<a1>` with zero prior submission (real production busy-turn flow!)
      await rt.bus.reportExecution(lead.id, "running");

      const wView = (await rt.modules.call(worker1.id, "keelbay_work_get", { workId })) as {
        steps: Array<{ submission: { arguments: Record<string, unknown> } }>;
      };
      await rt.modules.call(worker1.id, "keelbay_work_submit", {
        ...wView.steps[0].submission.arguments,
        items: [{ name: "contract", text: "W18 contract deliverable." }],
      });

      const wRec = workSvc.get(workId)!;
      const attempt1 = wRec.attempts[0]!;
      receiptMsgId = messageId(returnRef(attempt1, false));
      expect(rt.bus.deliveriesForMessage(receiptMsgId)[0]!.state).toBe("queued");

      // Coordinator opens output verbatim and asks the owner a clarification question
      await rt.modules.call(lead.id, "keelbay_work_open", {
        workId,
        attemptId: attempt1.id,
        ref: attempt1.items![0]!.ref,
        offset: 0,
        format: "text",
      });
      const leadView = (await rt.modules.call(lead.id, "keelbay_work_get", { workId })) as {
        askUser: { workId: string; expectedRevision: number; selection: string };
      };
      await rt.modules.call(lead.id, "keelbay_work_ask", {
        ...leadView.askUser,
        question: "Proceed with option A or B?",
        reason: "Requires owner input",
      });

      // Coordinator finishes its turn (`idle`): while question is open, receipt MUST NOT be cancelled
      // AND flushing MUST hold it (`permission_changed`) with ZERO premature coordinator wake!
      await rt.bus.reportExecution(lead.id, "idle");
      const afterAskStates = rt.bus.deliveriesForMessage(receiptMsgId).map((d) => d.state);
      expect(afterAskStates).not.toContain("cancelled");
      await rt.bus.flushPending([receiptMsgId]);
      const heldWhileOpen = rt.bus.deliveriesForMessage(receiptMsgId)[0]!;
      expect(heldWhileOpen.state).toBe("held");
      expect(heldWhileOpen.reason).toBe("permission_changed");

      // Invalidate the pending question via an unrelated room access revision bump (coordinator keeps delegate!)
      rt.modules.authorize({
        expectedRevision: rt.modules.roomRevision("room_w18_disp"),
        roomId: "room_w18_disp",
        sessionId: worker2.id,
        delegate: true,
        auto: false,
        accept: false,
      });
      expect(currentQuestion(workSvc.get(workId)!, rt.modules)).toBeUndefined();

      // Persist & hard-restart daemon on exact same KEELBAY_HOME to prove restart-idempotent recovery!
      rt.persist();
      srv.server.closeAllConnections();
      await new Promise<void>((r) => srv.server.close(() => r()));
      rt.modules.close();
      rt.store.close();

      srv = await boot();
      const rt2 = srv.runtime;
      const workSvc2 = rt2.modules.service<WorkServiceInternal>("work")!;
      await workSvc2.recover();

      const afterRecover = rt2.bus.deliveriesForMessage(receiptMsgId);
      expect(afterRecover).toHaveLength(1);
      expect(afterRecover[0]!.recipientSessionId).toBe(leadId);
      expect(afterRecover[0]!.state).toBe("submitted");

      // Second recover() MUST be 100% idempotent with zero duplicate dispatches!
      await workSvc2.recover();
      expect(rt2.bus.deliveriesForMessage(receiptMsgId)).toHaveLength(1);
      expect(rt2.bus.deliveriesForMessage(receiptMsgId)[0]!.state).toBe("submitted");
    } finally {
      srv.server.closeAllConnections();
      await new Promise<void>((r) => srv.server.close(() => r()));
      srv.runtime.modules.close();
      srv.runtime.store.close();
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
    }
  });

  it("W18-DEFECT-02 [P2]: once a superseding clarification answer is submitted to coordinator, lingering queued receipt is retired with zero duplicate wakes", async () => {
    const home = makeTempDir("keelbay-w18-dispatch-ans-");
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    const srv = await startServer(0, { seedDemo: false, native: () => [], semantic: false, intelligenceDisabled: true });
    try {
      const rt = srv.runtime;
      const workSvc = rt.modules.service<WorkServiceInternal>("work")!;
      const register = (id: string, pid: string, alias: string) =>
        rt.bus.registerSession({
          session: {
            id,
            provider: "codex",
            harness: "cli",
            host: "local",
            nativeIdentity: `w18a-${id}`,
            displayName: alias,
            alias,
            communicationEnabled: true,
          },
          participantId: pid,
        }).session;

      const lead = register("s_w18a_lead", "p_w18a_lead", "w18a_lead");
      const worker1 = register("s_w18a_w1", "p_w18a_w1", "w18a_w1");
      const worker2 = register("s_w18a_w2", "p_w18a_w2", "w18a_w2");

      rt.bus.createRoom({ id: "room_w18a", title: "W18 Answer Supersede Room", createdBy: "user", wakeMode: "swarm" });
      for (const pid of ["p_w18a_lead", "p_w18a_w1", "p_w18a_w2"]) {
        await rt.bus.joinRoom({ conversationId: "room_w18a", participantId: pid });
      }
      rt.modules.authorize({
        expectedRevision: rt.modules.roomRevision("room_w18a"),
        roomId: "room_w18a",
        sessionId: lead.id,
        delegate: true,
        auto: true,
        accept: true,
      });

      const plan = (await rt.modules.call(lead.id, "keelbay_plan_set", {
        roomId: "room_w18a",
        title: "W18 Answer Supersedes Receipt",
        objective: "Verify delivered receipt_answer retires queued receipt cleanly",
        autoDispatch: true,
        steps: [
          { id: "base", title: "Base", effect: "local", assignee: worker1.id, produces: ["contract"], requireReview: true },
          {
            id: "audit",
            title: "Audit",
            effect: "local",
            assignee: worker2.id,
            produces: ["review"],
            inputs: [{ stepId: "base", item: "contract" }],
          },
        ],
        idempotencyKey: "w18a-plan",
      })) as { workId: string };

      // Keep coordinator busy (`running`) during worker submission so original receipt genuinely stays `queued`
      await rt.bus.reportExecution(lead.id, "running");

      const wView = (await rt.modules.call(worker1.id, "keelbay_work_get", { workId: plan.workId })) as {
        steps: Array<{ submission: { arguments: Record<string, unknown> } }>;
      };
      await rt.modules.call(worker1.id, "keelbay_work_submit", {
        ...wView.steps[0].submission.arguments,
        items: [{ name: "contract", text: "W18a contract deliverable." }],
      });

      const wRec = workSvc.get(plan.workId)!;
      const attempt1 = wRec.attempts[0]!;
      const receiptMsgId = messageId(returnRef(attempt1, false));
      expect(rt.bus.deliveriesForMessage(receiptMsgId)[0]!.state).toBe("queued");

      await rt.modules.call(lead.id, "keelbay_work_open", {
        workId: plan.workId,
        attemptId: attempt1.id,
        ref: attempt1.items![0]!.ref,
        offset: 0,
        format: "text",
      });
      const leadView = (await rt.modules.call(lead.id, "keelbay_work_get", { workId: plan.workId })) as {
        askUser: { workId: string; expectedRevision: number; selection: string };
      };
      await rt.modules.call(lead.id, "keelbay_work_ask", {
        ...leadView.askUser,
        question: "Approve path A?",
        reason: "Need choice",
      });
      await rt.bus.reportExecution(lead.id, "idle");

      // Owner answers -> `stage()` atomically retires the superseded queued receipt AND delivers `receipt_answer_<q.id>`!
      await rt.modules.call("user", "keelbay_work_answer", {
        workId: plan.workId,
        expectedRevision: workSvc.get(plan.workId)!.revision,
        questionId: leadView.askUser.selection,
        answer: "Yes, use path A.",
      });
      const q = currentQuestion(workSvc.get(plan.workId)!, rt.modules)!;
      const answerMsgId = messageId(answerRef(q));
      expect(rt.bus.deliveriesForMessage(answerMsgId)[0]!.state).toBe("submitted");

      // Subsequent room access revision bump + recover() MUST retire the superseded queued receipt (zero duplicate wake!)
      rt.modules.authorize({
        expectedRevision: rt.modules.roomRevision("room_w18a"),
        roomId: "room_w18a",
        sessionId: worker2.id,
        delegate: true,
        auto: false,
        accept: false,
      });
      await workSvc.recover();
      expect(rt.bus.deliveriesForMessage(receiptMsgId)[0]!.state).toBe("cancelled");
    } finally {
      srv.server.closeAllConnections();
      await new Promise<void>((r) => srv.server.close(() => r()));
      srv.runtime.modules.close();
      srv.runtime.store.close();
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
    }
  });

  it("W18-DEFECT-02 [P2] (Test 4): answered-while-busy question invalidated BEFORE receipt_answer delivery cancels stale receipt_answer and wakes coordinator via receipt_<a.id>", async () => {
    const home = makeTempDir("keelbay-w18-dispatch-busyans-");
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    const boot = () =>
      startServer(0, { seedDemo: false, native: () => [], semantic: false, intelligenceDisabled: true });

    let srv = await boot();
    try {
      const rt = srv.runtime;
      const workSvc = rt.modules.service<WorkServiceInternal>("work")!;
      const register = (id: string, pid: string, alias: string) =>
        rt.bus.registerSession({
          session: {
            id,
            provider: "codex",
            harness: "cli",
            host: "local",
            nativeIdentity: `w18b-${id}`,
            displayName: alias,
            alias,
            communicationEnabled: true,
          },
          participantId: pid,
        }).session;

      const lead = register("s_w18b_lead", "p_w18b_lead", "w18b_lead");
      const worker1 = register("s_w18b_w1", "p_w18b_w1", "w18b_w1");
      const worker2 = register("s_w18b_w2", "p_w18b_w2", "w18b_w2");

      rt.bus.createRoom({ id: "room_w18b", title: "W18 Busy-Answered Invalidation Room", createdBy: "user", wakeMode: "swarm" });
      for (const pid of ["p_w18b_lead", "p_w18b_w1", "p_w18b_w2"]) {
        await rt.bus.joinRoom({ conversationId: "room_w18b", participantId: pid });
      }
      rt.modules.authorize({
        expectedRevision: rt.modules.roomRevision("room_w18b"),
        roomId: "room_w18b",
        sessionId: lead.id,
        delegate: true,
        auto: true,
        accept: true,
      });

      const plan = (await rt.modules.call(lead.id, "keelbay_plan_set", {
        roomId: "room_w18b",
        title: "W18 Busy Answer Before Delivery Invalidation",
        objective: "Verify receipt_<a.id> rescues wake when receipt_answer is invalidated before delivery",
        autoDispatch: true,
        steps: [
          { id: "base", title: "Base", effect: "local", assignee: worker1.id, produces: ["contract"], requireReview: true },
          {
            id: "audit",
            title: "Audit",
            effect: "local",
            assignee: worker2.id,
            produces: ["review"],
            inputs: [{ stepId: "base", item: "contract" }],
          },
        ],
        idempotencyKey: "w18b-plan",
      })) as { workId: string };

      // Coordinator stays busy (`running`) across BOTH worker submit AND owner answer!
      await rt.bus.reportExecution(lead.id, "running");
      const wView = (await rt.modules.call(worker1.id, "keelbay_work_get", { workId: plan.workId })) as {
        steps: Array<{ submission: { arguments: Record<string, unknown> } }>;
      };
      await rt.modules.call(worker1.id, "keelbay_work_submit", {
        ...wView.steps[0].submission.arguments,
        items: [{ name: "contract", text: "W18b contract deliverable." }],
      });

      const wRec = workSvc.get(plan.workId)!;
      const attempt1 = wRec.attempts[0]!;
      const receiptMsgId = messageId(returnRef(attempt1, false));
      expect(rt.bus.deliveriesForMessage(receiptMsgId)[0]!.state).toBe("queued");

      await rt.modules.call(lead.id, "keelbay_work_open", {
        workId: plan.workId,
        attemptId: attempt1.id,
        ref: attempt1.items![0]!.ref,
        offset: 0,
        format: "text",
      });
      const leadView = (await rt.modules.call(lead.id, "keelbay_work_get", { workId: plan.workId })) as {
        askUser: { workId: string; expectedRevision: number; selection: string };
      };
      await rt.modules.call(lead.id, "keelbay_work_ask", {
        ...leadView.askUser,
        question: "Proceed with path B?",
        reason: "Need input while busy",
      });

      // Owner answers while coordinator is STILL `running`: `receipt_answer` queues, `receipt_<a1>` stays spared!
      await rt.modules.call("user", "keelbay_work_answer", {
        workId: plan.workId,
        expectedRevision: workSvc.get(plan.workId)!.revision,
        questionId: leadView.askUser.selection,
        answer: "Use path B.",
      });
      const q = currentQuestion(workSvc.get(plan.workId)!, rt.modules)!;
      const answerMsgId = messageId(answerRef(q));
      expect(rt.bus.deliveriesForMessage(answerMsgId)[0]!.state).toBe("queued");
      expect(rt.bus.deliveriesForMessage(receiptMsgId)[0]!.state).toBe("queued");

      // BEFORE coordinator turns idle to receive `receipt_answer`, room access revision bumps -> invalidates `q`!
      rt.modules.authorize({
        expectedRevision: rt.modules.roomRevision("room_w18b"),
        roomId: "room_w18b",
        sessionId: worker2.id,
        delegate: true,
        auto: false,
        accept: false,
      });
      expect(currentQuestion(workSvc.get(plan.workId)!, rt.modules)).toBeUndefined();

      // Persist & hard-restart daemon (fresh idle coordinator) -> recover() MUST cancel stale `receipt_answer`
      // AND wake coordinator cleanly via `receipt_<a1>` with zero stranding & zero duplicates!
      rt.persist();
      srv.server.closeAllConnections();
      await new Promise<void>((r) => srv.server.close(() => r()));
      rt.modules.close();
      rt.store.close();

      srv = await boot();
      const rt2 = srv.runtime;
      const workSvc2 = rt2.modules.service<WorkServiceInternal>("work")!;
      await workSvc2.recover();

      expect(rt2.bus.deliveriesForMessage(answerMsgId)[0]!.state).toBe("cancelled");
      expect(rt2.bus.deliveriesForMessage(receiptMsgId)).toHaveLength(1);
      expect(rt2.bus.deliveriesForMessage(receiptMsgId)[0]!.state).toBe("submitted");

      // Second recover() is 100% idempotent!
      await workSvc2.recover();
      expect(rt2.bus.deliveriesForMessage(receiptMsgId)).toHaveLength(1);
      expect(rt2.bus.deliveriesForMessage(receiptMsgId)[0]!.state).toBe("submitted");
    } finally {
      srv.server.closeAllConnections();
      await new Promise<void>((r) => srv.server.close(() => r()));
      srv.runtime.modules.close();
      srv.runtime.store.close();
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
    }
  });
});
