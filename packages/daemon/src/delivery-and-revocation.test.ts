// Work control changes must preserve authorized history and invalidate stale actions.
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { credentialPath } from "@keelbay/mcp/local";
import { serializeWithMcpBudget } from "../../mcp/src/server.js";
import { ownerKeyPath } from "./identity.js";
import { createRuntime, seedDemoRoom, type DaemonRuntime } from "./runtime.js";
import { startServer } from "./server.js";
import type { Registry } from "./modules/learning/registry.js";
import { canonicalWorkRoot } from "./modules/learning/gain-gate.js";

const ROOM_A = "room_dev";
const LEAD = "s_lead";
const BUILDER = "s_builder";
const REVIEWER = "s_reviewer";

let seq = 0;
const nextKey = (prefix = "wfc") => `${prefix}-${++seq}`;

describe("Room Auto preset lifecycle, historical preservation, and implicit plan sourcing (HTTP)", () => {
  let started: Awaited<ReturnType<typeof startServer>>;
  let root: string;
  let home: string;
  let base: string;

  const auth = (id?: string) =>
    "Bearer " + readFileSync(id ? credentialPath(home, base, id)! : ownerKeyPath(home), "utf8").trim();

  const req = (path: string, credential?: string, body?: object) =>
    fetch(base + path, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", ...(credential ? { authorization: credential } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });

  const ownerApi = async (path: string, body?: object) => {
    const res = await req(path, auth(), body);
    const data = (await res.json()) as any;
    expect(res.ok, `${path} failed (${res.status}): ${JSON.stringify(data)}`).toBe(true);
    return data;
  };

  const access = () => ownerApi(`/api/rooms/${ROOM_A}/access`);
  const setAuto = async (enabled: boolean, target = LEAD) =>
    ownerApi("/api/access/work", {
      roomId: ROOM_A,
      mode: "auto_preset",
      enabled,
      ...(enabled ? { delegateSessionId: target } : {}),
      expectedRevision: (await access()).revision,
      idempotencyKey: nextKey("preset"),
    });
  const by = (actor: string, tool: string, body: object) =>
    req(`/api/agent/${actor}/tools/keelbay_${tool}`, auth(actor), body);
  const own = (tool: string, body: object = {}) => ownerApi(`/api/tools/keelbay_${tool}`, body);
  const view = (workId: string) => own("work_get", { workId });

  const startLocal = async (actor = LEAD) => {
    const res = await by(actor, "work_start", {
      roomId: ROOM_A,
      objective: "Verify local invoice amounts",
      assignee: BUILDER,
      effect: "local",
      requiredItems: ["out"],
      idempotencyKey: nextKey("start"),
    });
    const data = (await res.json()) as any;
    expect(res.status, JSON.stringify(data)).toBe(200);
    return data as { workId: string; attemptId: string };
  };

  const submitOut = (workId: string, attemptId: string, actor = BUILDER, text = "Done in local scope.") =>
    by(actor, "work_submit", {
      workId,
      attemptId,
      consumed: [],
      items: [{ name: "out", text }],
      idempotencyKey: nextKey("sub"),
    });

  async function reopen() {
    started.server.closeAllConnections();
    started.server.close();
    await once(started.server, "close");
    started = await startServer(0, { seedDemo: true, native: () => [] });
    base = "http://127.0.0.1:" + started.port;
  }

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "keelbay-wfc-http-"));
    home = join(root, "daemon");
    vi.stubEnv("HOME", root);
    vi.stubEnv("KEELBAY_HOME", home);
    vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
    started = await startServer(0, { seedDemo: true, native: () => [] });
    base = "http://127.0.0.1:" + started.port;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    started.server.closeAllConnections();
    started.server.close();
    await once(started.server, "close");
    rmSync(root, { recursive: true, force: true });
  });

  it.each(["inflight", "delivered", "accepted", "switch"] as const)(
    "fresh-room Auto preset %s survives disable/switch/restart/re-enable while stripping old coordinator control",
    async (mode) => {
      await setAuto(true, LEAD);
      const { workId, attemptId } = await startLocal(LEAD);

      if (mode !== "inflight") {
        expect((await submitOut(workId, attemptId)).status).toBe(200);
      }
      if (mode === "accepted" || mode === "switch") {
        const d = await view(workId);
        await own("work_open", {
          workId,
          attemptId,
          deliveryId: d.deliveryId,
          ref: d.steps[0].attempt.items[0].ref,
          format: "text",
        });
        await own("work_accept", {
          workId,
          expectedRevision: 1,
          attemptIds: [attemptId],
          note: "Owner verified invoice total",
          idempotencyKey: nextKey("acc"),
        });
      }

      // Impact preview before disable/switch MUST report accurate breakdown including delivered/completed/inflight
      const preAccess = await access();
      expect(preAccess.auto.impact).toBeDefined();
      if (mode === "inflight") expect(preAccess.auto.impact.inFlightSentAttemptCount).toBe(1);
      if (mode === "delivered") expect(preAccess.auto.impact.deliveredWorkCount).toBe(1);
      if (mode === "accepted" || mode === "switch") expect(preAccess.auto.impact.completedWorkCount).toBe(1);

      // Disable Auto OR switch Auto delegate to REVIEWER
      await setAuto(mode === "switch", REVIEWER);

      // Old coordinator MUST immediately lose ALL future control and read access
      const leadGet = await by(LEAD, "work_get", { workId });
      expect(leadGet.status).toBe(404);
      const leadStart = await by(LEAD, "work_start", {
        roomId: ROOM_A,
        objective: "Unauthorized follow-up",
        assignee: BUILDER,
        effect: "local",
        requiredItems: ["out"],
        idempotencyKey: nextKey("unauth"),
      });
      expect(leadStart.status).toBe(403);

      const afterOff = await view(workId);
      if (mode === "inflight") {
        expect(afterOff.state).toBe("working");
        expect(afterOff.steps[0].status).toBe("assignment_sent");
        const receiptsBefore = started.runtime.bus.deliveries.filter((d) => d.recipientSessionId === LEAD).length;
        // Already-sent attempt settles cleanly to delivered, with ZERO new receipt sent to retired LEAD
        const late = await submitOut(workId, attemptId);
        expect(late.status).toBe(200);
        const settled = await view(workId);
        expect(settled.state).toBe("delivered");
        expect(settled.deliveryId).toMatch(/^deliv_/);
        const receiptsAfter = started.runtime.bus.deliveries.filter((d) => d.recipientSessionId === LEAD).length;
        expect(receiptsAfter).toBe(receiptsBefore);
      } else if (mode === "delivered") {
        expect(afterOff.state).toBe("delivered");
        const catalog = await own("work_results", { collection: "delivered", roomId: ROOM_A });
        expect(catalog.results.some((r: any) => r.workId === workId)).toBe(true);
      } else {
        expect(afterOff.state).toBe("completed");
        expect(afterOff.acceptances[0].status).toBe("active");
      }

      // Restart daemon -> state persists cleanly
      await reopen();
      const restored = await view(workId);
      const expectedFinal = mode === "accepted" || mode === "switch" ? "completed" : "delivered";
      expect(restored.state).toBe(expectedFinal);

      // Re-enabling Auto for LEAD creates a fresh epoch: state stays intact AND LEAD still cannot control old work
      if (mode !== "switch") {
        await setAuto(true, LEAD);
        const afterOn = await view(workId);
        expect(afterOn.state).toBe(expectedFinal);
        const oldLeadRead = await by(LEAD, "work_get", { workId });
        expect(oldLeadRead.status).toBe(404);
      }
    },
  );

  it("Authorization changes: explicit manual delegate revoke, leaveRoom, and source revision MUST still block/invalidate", async () => {
    await setAuto(true, LEAD);
    // 1) Explicit manual delegate=false revoke (even after preset off!) MUST invalidate & block
    const w1 = await startLocal(LEAD);
    expect((await submitOut(w1.workId, w1.attemptId)).status).toBe(200);
    const d1 = await view(w1.workId);
    await own("work_open", { workId: w1.workId, attemptId: w1.attemptId, deliveryId: d1.deliveryId, ref: d1.steps[0].attempt.items[0].ref, format: "text" });
    await own("work_accept", { workId: w1.workId, expectedRevision: 1, attemptIds: [w1.attemptId], note: "Signed 1", idempotencyKey: nextKey("acc1") });

    await setAuto(false);
    expect((await view(w1.workId)).state).toBe("completed");

    // Unchanged member form submit (delegate=false without revokeHistorical) is a non-destructive no-op
    await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(ROOM_A), roomId: ROOM_A, sessionId: LEAD, delegate: false, auto: false, accept: false });
    expect((await view(w1.workId)).state).toBe("completed");
    expect((await view(w1.workId)).acceptances[0].status).toBe("active");

    // Explicit historical revocation (revokeHistorical: true) MUST invalidate historical work
    await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(ROOM_A),
      roomId: ROOM_A,
      sessionId: LEAD,
      delegate: false,
      auto: false,
      accept: false,
      revokeHistorical: true,
    });
    const afterExplicitRevoke = await view(w1.workId);
    expect(afterExplicitRevoke.state).toBe("blocked");
    expect(afterExplicitRevoke.acceptances[0].status).toBe("invalidated");

    // Active manual delegate=true -> false transition MUST ALSO invalidate & block
    await setAuto(true, LEAD);
    const w1b = await startLocal(LEAD);
    expect((await submitOut(w1b.workId, w1b.attemptId)).status).toBe(200);
    const d1b = await view(w1b.workId);
    await own("work_open", { workId: w1b.workId, attemptId: w1b.attemptId, deliveryId: d1b.deliveryId, ref: d1b.steps[0].attempt.items[0].ref, format: "text" });
    await own("work_accept", { workId: w1b.workId, expectedRevision: 1, attemptIds: [w1b.attemptId], note: "Signed 1b", idempotencyKey: nextKey("acc1b") });
    await ownerApi("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(ROOM_A), roomId: ROOM_A, sessionId: LEAD, delegate: false, auto: false, accept: false });
    const afterActiveRevoke = await view(w1b.workId);
    expect(afterActiveRevoke.state).toBe("blocked");
    expect(afterActiveRevoke.acceptances[0].status).toBe("invalidated");

    // 2) Coordinator leaving room after preset off MUST invalidate & block
    await setAuto(true, REVIEWER);
    const w2 = await startLocal(REVIEWER);
    expect((await submitOut(w2.workId, w2.attemptId)).status).toBe(200);
    await setAuto(false);
    expect((await view(w2.workId)).state).toBe("delivered");

    await started.runtime.bus.leaveRoom({ conversationId: ROOM_A, participantId: "p_reviewer" });
    const afterLeave = await view(w2.workId);
    expect(afterLeave.state).toBe("blocked");
    expect(afterLeave.steps[0].status).toBe("permission_changed");
  });

  it("user-owned implicit room-default plan stops Step 2 on Auto off / switch / restart / off->on, while explicit autoDispatch continues", async () => {
    await setAuto(true, LEAD);
    const makePlan = (explicit: boolean) =>
      own("plan_set", {
        roomId: ROOM_A,
        objective: explicit ? "Explicit auto plan" : "Implicit room-default plan",
        ...(explicit ? { autoDispatch: true } : {}),
        steps: [
          { id: "first", title: "write", produces: ["out"], effect: "local", assignee: BUILDER },
          { id: "second", title: "audit", produces: ["review"], effect: "local", assignee: REVIEWER, inputs: [{ stepId: "first", item: "out" }] },
        ],
        idempotencyKey: nextKey("plan"),
      });

    const pImplicitOff = await view((await makePlan(false)).workId);
    const pExplicitOff = await view((await makePlan(true)).workId);
    expect(pImplicitOff.steps[0].status).toBe("assignment_sent");
    expect(pExplicitOff.steps[0].status).toBe("assignment_sent");

    // Impact preview counts the implicit user-owned room-default plan as affected
    const pre = await access();
    expect(pre.auto.impact.affectedActiveWorkCount).toBeGreaterThanOrEqual(1);
    expect(pre.auto.impact.unsentAutoAttemptCount).toBeGreaterThanOrEqual(1);

    // Turn Auto OFF while step 1 is in flight
    await setAuto(false);

    // Submit step 1 on both plans
    expect((await submitOut(pImplicitOff.workId, pImplicitOff.steps[0].current)).status).toBe(200);
    expect((await submitOut(pExplicitOff.workId, pExplicitOff.steps[0].current)).status).toBe(200);
    await started.runtime.modules.tick();

    const afterImplicit = await view(pImplicitOff.workId);
    const afterExplicit = await view(pExplicitOff.workId);
    // Implicit plan MUST NOT auto-dispatch step 2, and MUST allow manual start
    expect(afterImplicit.steps[1].current).toBeUndefined();
    expect(afterImplicit.steps[1].status).toBe("ready");
    expect(afterImplicit.userDecision).toBe("start");
    // Explicit plan continues auto-dispatching step 2
    expect(afterExplicit.steps[1].current).toBeTruthy();

    // Restart + turn Auto BACK ON must NOT auto-resurrect the old implicit plan's step 2
    await reopen();
    await setAuto(true, LEAD);
    await started.runtime.modules.tick();
    const afterReEnable = await view(pImplicitOff.workId);
    expect(afterReEnable.steps[1].current).toBeUndefined();

    // Manual dispatch by owner still cleanly starts step 2
    const manual = await own("work_dispatch", {
      workId: pImplicitOff.workId,
      expectedRevision: afterReEnable.revision,
      stepId: "second",
      idempotencyKey: nextKey("manual2"),
    });
    expect(manual.attemptId).toBeTruthy();

    // Switching Auto delegate also stops an implicit room-default plan's step 2
    const pImplicitSwitch = await view((await makePlan(false)).workId);
    await setAuto(true, REVIEWER);
    expect((await submitOut(pImplicitSwitch.workId, pImplicitSwitch.steps[0].current)).status).toBe(200);
    await started.runtime.modules.tick();
    const afterSwitch = await view(pImplicitSwitch.workId);
    expect(afterSwitch.steps[1].current).toBeUndefined();
    expect(afterSwitch.steps[1].status).toBe("ready");

    // User explicit direct local single-step work_start still auto-delivers (never regresses to forced acceptance)
    const direct = await own("work_start", {
      roomId: ROOM_A,
      objective: "Direct local check",
      assignee: BUILDER,
      effect: "local",
      completionPolicy: "delivery",
      requiredItems: ["out"],
      idempotencyKey: nextKey("direct"),
    });
    expect((await submitOut(direct.workId, direct.attemptId)).status).toBe(200);
    expect((await view(direct.workId)).state).toBe("delivered");
  });
});

describe("Delivery/Clarification, Async Retrieval Freshness, Many-Room Coverage, Owner Memory Paging, Sample Sufficiency", () => {
  let root = "";
  let home = "";
  let rt: DaemonRuntime;

  const call = async (name: string, body: object = {}, actor = "user") =>
    (await rt.modules.call(actor, "keelbay_" + name, body)) as any;

  async function startWork(opts: {
    roomId?: string;
    actor?: string;
    assignee?: string;
    objective?: string;
    completionPolicy?: "delivery" | "owner_acceptance" | "legacy";
    inputs?: object[];
  } = {}) {
    return call(
      "work_start",
      {
        roomId: opts.roomId ?? ROOM_A,
        assignee: opts.assignee ?? BUILDER,
        objective: opts.objective ?? `Task ${nextKey("obj")}`,
        effect: "local",
        ...(opts.completionPolicy ? { completionPolicy: opts.completionPolicy } : {}),
        requiredItems: ["out"],
        inputs: opts.inputs ?? [],
        idempotencyKey: nextKey("ws"),
      },
      opts.actor ?? "user",
    );
  }

  async function submitWork(workId: string, attemptId: string, text = "ok", actor = BUILDER) {
    return call(
      "work_submit",
      { workId, attemptId, consumed: [], items: [{ name: "out", text }], idempotencyKey: nextKey("sub") },
      actor,
    );
  }

  async function acceptWork(workId: string, actor = "user") {
    const d = await call("work_get", { workId }, actor);
    await call(
      "work_accept",
      {
        workId,
        expectedRevision: d.revision,
        attemptIds: d.steps.map((s: any) => s.current),
        note: "verified",
        idempotencyKey: nextKey("acc"),
      },
      actor,
    );
    return call("work_get", { workId }, actor);
  }

  async function createApprovedMemory(topic: string, content: string, roomId = ROOM_A) {
    const sent = await rt.bus.send({
      conversationId: roomId,
      senderId: "user",
      target: { kind: "participant", id: "user" },
      text: content,
      idempotencyKey: nextKey("memsrc"),
    });
    const search = await call("search", { roomId, query: "", forHandoff: true, ranked: false, limit: 30 });
    const hit = search.matches.find((m: any) => m.messageId === sent.message.id);
    const selection = { source: roomId, recipient: BUILDER, objective: "memory", refs: [hit.ref], allowLearning: true };
    const preview = await call("context_preview", selection);
    const grant = await call("context_grant", { selection, preview: preview.preview, idempotencyKey: nextKey("mg") });
    const proposed = await call("memory_propose", {
      kind: "fact",
      topic,
      content,
      grants: [grant.id],
      scope: { kind: "room", id: roomId },
    });
    await call("asset_decide", {
      assetId: proposed.assetId,
      version: proposed.id,
      hash: proposed.hash,
      expectedRevision: proposed.revision ?? 1,
      action: "adopt",
      reason: "approved",
    });
    return proposed.id as string;
  }

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "keelbay-wfc-rt-"));
    home = join(root, "daemon");
    vi.stubEnv("HOME", root);
    vi.stubEnv("KEELBAY_HOME", home);
    vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
    rt = createRuntime({ home, native: () => [], hydrate: true });
    await seedDemoRoom(rt);
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(ROOM_A), roomId: ROOM_A, sessionId: LEAD, delegate: true, auto: true, accept: true });
    const reg = rt.modules.service<Registry>("learning")!;
    await call("learning_configure", {
      expectedRevision: reg.runtime.policy.revision,
      enabled: ["memory", "individual", "team"],
      autoCapture: false,
      semantic: true,
      dailySteps: 800,
      idleSeconds: 60,
      paused: false,
    });
    rt.persist();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    try {
      rt.modules.close();
    } finally {
      rt.store.close();
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("stale pre-review askUser cannot reopen delivered work; paused work hides unread delivered notice; non-delivered work has no deliveryId", async () => {
    // 1) Stale pre-review askUser arriving after review approval delivered the work MUST be rejected with 0 side effects
    const plan = await call(
      "plan_set",
      {
        roomId: ROOM_A,
        objective: "Reviewed local report",
        completionPolicy: "delivery",
        autoDispatch: true,
        steps: [{ id: "write", title: "Draft", effect: "local", produces: ["out"], assignee: BUILDER, requireReview: true }],
        idempotencyKey: nextKey("pask"),
      },
      LEAD,
    );
    const attemptId = (await call("work_get", { workId: plan.workId })).steps[0].current;
    await submitWork(plan.workId, attemptId, "Report ready");
    // Coordinator reads output and obtains legitimate pre-review askUser offer
    await call("work_get", { workId: plan.workId }, LEAD);
    const preReview = await call("work_get", { workId: plan.workId }, LEAD);
    expect(preReview.askUser).toBeTruthy();

    // User approves review -> work immediately auto-delivers
    await call("work_get", { workId: plan.workId });
    await call("work_review", {
      workId: plan.workId,
      expectedRevision: 1,
      attemptId,
      verdict: "approve",
      reason: "Approved",
      idempotencyKey: nextKey("rev"),
    });
    expect((await call("work_get", { workId: plan.workId })).state).toBe("delivered");
    expect((await call("work_get", { workId: plan.workId }, LEAD)).askUser).toBeUndefined();

    // Replaying the stale pre-review askUser MUST fail cleanly and keep work delivered
    await expect(
      call("work_ask", { ...preReview.askUser, question: "Which currency?", reason: "Unclear currency" }, LEAD),
    ).rejects.toThrow("question_unavailable");
    const afterLateAsk = await call("work_get", { workId: plan.workId });
    expect(afterLateAsk.state).toBe("delivered");
    expect(afterLateAsk.questions ?? []).toHaveLength(0);

    // 2) Pause delivered work -> notification is paused & unreadCount drops to 0; resume restores live delivery
    const delivId = afterLateAsk.deliveryId;
    const itemRef = afterLateAsk.steps[0].attempt.items[0].ref;
    await call("work_control", {
      workId: plan.workId,
      expectedRevision: 1,
      action: "pause",
      reason: "Hold temporarily",
      idempotencyKey: nextKey("pause"),
    });
    const pausedView = await call("work_get", { workId: plan.workId });
    expect(pausedView.state).toBe("paused");
    expect(pausedView.deliveryId).toBeUndefined();
    const notices = await call("work_notifications", { roomId: ROOM_A });
    expect(notices.unreadCount).toBe(0);
    expect(notices.notifications[0]?.status).toBe("paused");
    expect((await call("work_results", { collection: "delivered", roomId: ROOM_A })).results).toHaveLength(0);
    await expect(
      call("work_open", { workId: plan.workId, attemptId, ref: itemRef, deliveryId: delivId, format: "text" }),
    ).rejects.toThrow("delivery_unavailable");

    // 3) owner_acceptance work in awaiting_acceptance MUST NOT expose a live deliveryId
    const manual = await startWork({ completionPolicy: "owner_acceptance" });
    await submitWork(manual.workId, manual.attemptId, "Awaiting owner sign-off");
    const manualView = await call("work_get", { workId: manual.workId });
    expect(manualView.state).toBe("awaiting_acceptance");
    expect(manualView.deliveryId).toBeUndefined();
    // Owner can still legally open the item directly without deliveryId
    const directOpen = await call("work_open", {
      workId: manual.workId,
      attemptId: manual.attemptId,
      ref: manualView.steps[0].attempt.items[0].ref,
      format: "text",
    });
    expect(directOpen.text).toContain("Awaiting owner sign-off");
  });

  it.each(["cancel", "pause", "rework", "accept"] as const)(
    "async semantic ranking re-verifies live results on concurrent %s in both work_results and unified_search",
    async (mutation) => {
      const query = "quarterly local audit summary";
      for (const tool of ["work_results", "unified_search"] as const) {
        const w = await startWork({ completionPolicy: "delivery", objective: `R1 ${mutation} ${tool}` });
        await submitWork(w.workId, w.attemptId, `${query} content for ${mutation}`);
        const liveView = await call("work_get", { workId: w.workId });
        expect(liveView.state).toBe("delivered");

        let release!: () => void;
        let enter!: () => void;
        const gate = new Promise<void>((ok) => { release = ok; });
        const entered = new Promise<void>((ok) => { enter = ok; });
        (rt.modules as any).services.set("semantic", {
          revision: `r1-${mutation}-${tool}`,
          vectors: async (_q: string, docs: unknown[]) => {
            enter();
            await gate;
            return docs.map(() => 0.85);
          },
          rerank: async (_q: string, docs: unknown[]) => docs.map(() => 0.9),
        });

        const args =
          tool === "work_results"
            ? { roomId: ROOM_A, workId: w.workId, collection: "delivered", field: "content", query, ranked: true }
            : { roomId: ROOM_A, workId: w.workId, query, ranked: true };
        const pending = call(tool, args);
        await Promise.race([entered, new Promise((_, rej) => setTimeout(() => rej(new Error("semantic gate timeout")), 2000))]);

        if (mutation === "cancel") {
          await call("work_control", { workId: w.workId, expectedRevision: 1, action: "cancel", reason: "cancelled", idempotencyKey: nextKey("c") });
        } else if (mutation === "pause") {
          await call("work_control", { workId: w.workId, expectedRevision: 1, action: "pause", reason: "paused", idempotencyKey: nextKey("p") });
        } else if (mutation === "rework") {
          await call("work_dispatch", {
            workId: w.workId,
            expectedRevision: 1,
            stepId: liveView.steps[0].id,
            retryOf: w.attemptId,
            reason: "rework required",
            idempotencyKey: nextKey("rw"),
          });
        } else if (mutation === "accept") {
          await acceptWork(w.workId);
        }

        release();
        const res = await pending;
        const rows = (tool === "work_results" ? res.results : res.groups.results) as any[];
        if (mutation === "accept") {
          // Delivered collection MUST drop an accepted item (its deliveryId is no longer live!)
          expect(rows.filter((r) => r.status === "delivered")).toHaveLength(0);
        } else {
          expect(rows).toHaveLength(0);
        }
      }
    },
  );

  it("30/60/77/92/100-room workspace preserves sole exact hit and stays <= 14 KiB (never hits 16 KiB MCP fallback)", async () => {
    const query = "STATUS2906_UNIQUE";
    await rt.bus.send({
      conversationId: ROOM_A,
      senderId: "user",
      target: { kind: "participant", id: "user" },
      text: `${query} this is the sole exact match`,
      idempotencyKey: nextKey("sole"),
    });

    for (let i = 1; i <= 100; i++) {
      const id = `room_scale_${i}`;
      rt.bus.createRoom({ id, title: `Scale Room ${i}`, createdBy: "user" });
      await rt.bus.joinRoom({ conversationId: id, participantId: "p_builder" });
      if (![30, 60, 75, 90, 100].includes(i)) continue;

      const res = await call("unified_search", { query, ranked: false }, BUILDER);
      const rawBytes = Buffer.byteLength(JSON.stringify(res), "utf8");
      const serialized = serializeWithMcpBudget("keelbay_unified_search", res);
      const wire = JSON.parse(serialized);
      expect(rawBytes, `rooms=${i + 1} rawBytes=${rawBytes}`).toBeLessThanOrEqual(14 * 1024);
      expect(wire.error).toBeUndefined();
      expect(wire.groups?.messages).toHaveLength(1);
      expect(wire.groups.messages[0].text).toContain(query);
      expect(wire.coverage?.messages?.sourceSummary?.total).toBeGreaterThanOrEqual(i + 1);

      // Zero-hit query in 100 rooms also stays bounded <= 14 KiB and valid JSON
      if (i === 100) {
        const emptyRes = await call("unified_search", { query: "NO_SUCH_TOKEN_999", ranked: false }, BUILDER);
        expect(Buffer.byteLength(JSON.stringify(emptyRes), "utf8")).toBeLessThanOrEqual(14 * 1024);
        const emptyWire = JSON.parse(serializeWithMcpBudget("keelbay_unified_search", emptyRes));
        expect(emptyWire.error).toBeUndefined();
        expect(emptyWire.groups?.messages).toEqual([]);
      }
    }
  });

  it("owner memory search paginates >12 approved memories losslessly from unified_search -> keelbay_memory_search with 0 skips/dups/fake supplies", async () => {
    const query = "MEMCLIP841";
    const expectedIds = new Set<string>();
    for (let i = 0; i < 15; i++) {
      const vid = await createApprovedMemory(`${query} topic ${String(i).padStart(2, "0")}`, `${query} body record ${i}`);
      expectedIds.add(vid);
    }

    const first = await call("unified_search", { query, roomId: ROOM_A, ranked: false });
    expect(first.groups.memories.length).toBe(6);
    expect(first.coverage.memories.truncated).toBe(true);
    expect(first.coverage.memories.nextCursor).toBeTruthy();
    expect(first.coverage.memories.continueWith?.tool).toBe("keelbay_memory_search");

    const seen: string[] = first.groups.memories.map((m: any) => m.version);
    let cursor: string | null = first.coverage.memories.nextCursor;
    let pages = 1;
    while (cursor) {
      const next = await call("memory_search", {
        ...(first.coverage.memories.continueWith?.args ?? { query, roomId: ROOM_A, ranked: false }),
        cursor,
      });
      for (const e of next.entries) seen.push(e.version);
      cursor = next.nextCursor;
      pages++;
      expect(pages).toBeLessThan(10);
    }

    // Exact 15/15 coverage, zero duplicates, zero skips
    expect(seen).toHaveLength(15);
    expect(new Set(seen)).toEqual(expectedIds);

    // Owner browsing MUST NOT write agent supply rows
    const db = new DatabaseSync(rt.paths.db, { readOnly: true });
    try {
      const rows = db.prepare("SELECT * FROM supplies WHERE actor = 'user'").all();
      expect(rows).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("samplePoolReport() strictly distinguishes candidate roots from observed real A/A (0/1/9/10) and enrolled protection (0/1), handles revocation, and keeps pools disjoint", async () => {
    const reg = rt.modules.service<Registry>("learning")!;
    await call("learning_configure", {
      expectedRevision: reg.runtime.policy.revision,
      enabled: ["memory", "individual", "team"],
      autoCapture: true,
      semantic: false,
      paused: false,
      idleSeconds: 60,
      dailySteps: 800,
    });

    // 0) Empty workspace -> insufficient
    const ev0 = (await call("learning_overview", {})).sampleEvidence;
    expect(ev0.insufficientEvidence).toBe(true);
    expect(ev0.recordedRealAA).toBe(0);
    expect(ev0.enrolledProtection).toBe(0);
    expect(ev0.realAaBarActive).toBe(false);

    // before/after differential: same local delivery work unaccepted is excluded from both pools
    const unaccepted = await startWork({ completionPolicy: "delivery", objective: "F23 differential work" });
    await submitWork(unaccepted.workId, unaccepted.attemptId, "Delivered but unaccepted");
    const evUnaccepted = (await call("learning_overview", {})).sampleEvidence;
    expect(evUnaccepted.excludedNoAcceptance).toBe(1);
    expect(evUnaccepted.effectiveProtection + evUnaccepted.effectiveRealAA).toBe(0);
    expect(evUnaccepted.insufficientEvidence).toBe(true);

    // Formally accept enough works to collect >= 10 real_calibration roots and >= 2 protection roots
    const realWorks: string[] = [];
    const protWorks: string[] = [];
    for (let i = 0; i < 60 && (realWorks.length < 10 || protWorks.length < 2); i++) {
      const w = i === 0 ? unaccepted : await startWork({ completionPolicy: "delivery", objective: `L1 sample root ${i}` });
      if (i > 0) await submitWork(w.workId, w.attemptId, `L1 clean output ${i}`);
      await acceptWork(w.workId);
      const pool = reg.admission.effectivePool(canonicalWorkRoot(w.workId));
      if (pool === "real_calibration") realWorks.push(w.workId);
      else protWorks.push(w.workId);

      // Even after first eligible real_calibration root (and protection roots), recordedRealAA is STILL 0 -> MUST be insufficient!
      if (realWorks.length === 1 && protWorks.length >= 1) {
        const evEarly = (await call("learning_overview", {})).sampleEvidence;
        expect(evEarly.effectiveRealAA).toBeGreaterThanOrEqual(1);
        expect(evEarly.recordedRealAA).toBe(0);
        expect(evEarly.insufficientEvidence).toBe(true);
      }
    }
    expect(realWorks.length).toBeGreaterThanOrEqual(10);
    expect(protWorks.length).toBeGreaterThanOrEqual(2);

    // Disjointness invariant: zero overlap between protection roots and real_calibration roots
    const protRoots = new Set(protWorks.map((id) => canonicalWorkRoot(id)));
    const realRoots = new Set(realWorks.map((id) => canonicalWorkRoot(id)));
    for (const r of protRoots) expect(realRoots.has(r)).toBe(false);

    // Enroll protection case(s), record 9 real A/A observations -> STILL insufficient (9 < 10)
    (reg.curator.pipeline as any).syncAcceptedProtections();
    const manifest = (reg.curator.calibration as any).activeSpec().manifest as string;
    const recordRealAa = (workId: string, idx: number) => {
      rt.store.command(rt.bus, (tx) => {
        reg.curator.calibration.recordRealReading(tx, {
          id: `aa-${idx}`,
          manifest,
          kind: "real_aa",
          workId,
          at: new Date(Date.now() + idx * 1000).toISOString(),
          pairScoreA: 0,
          pairScoreB: 0,
          disagreed: false,
        } as any);
      });
    };
    for (let i = 0; i < 9; i++) recordRealAa(realWorks[i]!, i);
    const ev9 = (await call("learning_overview", {})).sampleEvidence;
    expect(ev9.recordedRealAA).toBe(9);
    expect(ev9.enrolledProtection).toBeGreaterThanOrEqual(1);
    expect(ev9.realAaBarActive).toBe(false);
    expect(ev9.insufficientEvidence).toBe(true);

    // Record 10th real A/A -> BOTH pools now have authoritative observed/enrolled evidence -> sufficient!
    recordRealAa(realWorks[9]!, 9);
    const ev10 = (await call("learning_overview", {})).sampleEvidence;
    expect(ev10.recordedRealAA).toBe(10);
    expect(ev10.enrolledProtection).toBeGreaterThanOrEqual(1);
    expect(ev10.realAaBarActive).toBe(true);
    expect(ev10.insufficientEvidence).toBe(false);

    // Revoke 1 real A/A work (cancel/retire acceptance) -> drops 10 -> 9 -> MUST flip back to insufficient!
    rt.store.command(rt.bus, (tx) => {
      rt.store.acceptances.retire(tx, realWorks[9]!, "test_revoke_aa", "invalidated");
    });
    const evAfterRevoke = (await call("learning_overview", {})).sampleEvidence;
    expect(evAfterRevoke.recordedRealAA).toBe(9);
    expect(evAfterRevoke.realAaBarActive).toBe(false);
    expect(evAfterRevoke.insufficientEvidence).toBe(true);
  });
});
