import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { credentialPath } from "@keelbay/mcp/local";
import { ownerKeyPath } from "./identity.js";
import { startServer } from "./server.js";

const ROOM_A = "room_dev";
const LEAD = "s_lead";
const BUILDER = "s_builder";
const REVIEWER = "s_reviewer";

let seq = 0;
const nextKey = (prefix = "ra") => `${prefix}-${++seq}`;

describe("Work history and room access over HTTP", () => {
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

  const startLocal = async (actor = LEAD, objective = "Verify local invoice amounts") => {
    const res = await by(actor, "work_start", {
      roomId: ROOM_A,
      objective,
      assignee: BUILDER,
      effect: "local",
      requiredItems: ["out"],
      idempotencyKey: nextKey("start"),
    });
    const data = (await res.json()) as any;
    expect(res.status, JSON.stringify(data)).toBe(200);
    return data as { workId: string; attemptId: string };
  };

  const submitOut = (workId: string, attemptId: string, text = "Done in local scope.", actor = BUILDER) =>
    by(actor, "work_submit", {
      workId,
      attemptId,
      consumed: [],
      items: [{ name: "out", text }],
      idempotencyKey: nextKey("sub"),
    });

  const signWork = async (workId: string, attemptId: string) => {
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
      note: "Owner verified output",
      idempotencyKey: nextKey("acc"),
    });
  };

  async function reopen() {
    started.server.closeAllConnections();
    started.server.close();
    await once(started.server, "close");
    started = await startServer(0, { seedDemo: true, native: () => [] });
    base = "http://127.0.0.1:" + started.port;
  }

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "keelbay-work-access-and-history-"));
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

  it.each(["off", "switch"] as const)(
    "retired coordinator cannot read post-revocation outputs via work_get, work_episodes, or unified_search across preset %s / restart / re-enable, while worker & active coordinator keep legitimate access",
    async (change) => {
      await setAuto(true, LEAD);

      // Positive control: active coordinator CAN read episodes/unified_search while authorized
      const activeWork = await startLocal(LEAD, "Active coordinator visibility positive control");
      const activeMarker = "ACTIVE_COORD_OK_901";
      expect((await submitOut(activeWork.workId, activeWork.attemptId, `${activeMarker} report`)).status).toBe(200);
      const posEp = await (await by(LEAD, "work_episodes", { query: activeMarker, roomId: ROOM_A, ranked: false })).json();
      expect(JSON.stringify(posEp)).toContain(activeMarker);

      // Control change: start work -> turn Auto off / switch delegate -> worker submits brand new text
      const { workId, attemptId } = await startLocal(LEAD, "Post-retirement confidential invoice");
      await setAuto(change === "switch", REVIEWER);

      const label = "ALPINE731_SECRET";
      expect((await submitOut(workId, attemptId, `${label} local result.`)).status).toBe(200);
      expect((await view(workId)).state).toBe("delivered");

      for (const phase of ["retired", "restart", "regrant"] as const) {
        if (phase === "restart") await reopen();
        if (phase === "regrant") await setAuto(true, LEAD);

        for (const actor of [LEAD, REVIEWER, BUILDER] as const) {
          const getStatus = (await by(actor, "work_get", { workId })).status;
          if (actor === BUILDER) expect(getStatus).toBe(200);
          else expect(getStatus).toBe(404);

          for (const tool of ["work_episodes", "unified_search"] as const) {
            for (const extra of [{}, { workId }]) {
              const res = await by(actor, tool, { query: label, roomId: ROOM_A, ranked: false, ...extra });
              const body = await res.text();
              if (actor === BUILDER) {
                expect(body, `${actor} ${tool} ${phase} must retain own execution history`).toContain(label);
              } else {
                expect(body, `${actor} ${tool} ${phase} ${JSON.stringify(extra)} leaked post-revocation output`).not.toContain(
                  label,
                );
              }
            }
          }
        }
      }
    },
  );

  it("unchanged member role save is a non-destructive no-op, stale expectedRevision returns 409, idempotent replay works, and explicit revokeHistorical invalidates", async () => {
    await setAuto(true, LEAD);
    const { workId, attemptId } = await startLocal(LEAD);
    expect((await submitOut(workId, attemptId)).status).toBe(200);
    await signWork(workId, attemptId);
    expect((await view(workId)).state).toBe("completed");

    // Capture revision while Auto is ON (simulating Tab 2 open before Tab 1 disables Auto)
    const tab2Rev = (await access()).revision;

    // Tab 1 disables Auto -> work stays completed & active
    await setAuto(false);
    expect((await view(workId)).state).toBe("completed");
    expect((await view(workId)).acceptances[0].status).toBe("active");

    // Tab 2 submits stale member role form with old expectedRevision -> MUST reject 409 & NOT re-enable!
    const staleRes = await req("/api/access/work", auth(), {
      roomId: ROOM_A,
      sessionId: LEAD,
      delegate: true,
      auto: true,
      accept: false,
      expectedRevision: tab2Rev,
      idempotencyKey: nextKey("tab2"),
    });
    expect(staleRes.status).toBe(409);
    expect(started.runtime.modules.grant(ROOM_A, LEAD)?.delegate).toBe(false);
    expect(started.runtime.modules.grant(ROOM_A, LEAD)?.auto).toBe(false);

    // Fresh unchanged Apply with delegate:false, auto:false, accept:false (NO revokeHistorical) -> NO-OP!
    const curRev = (await access()).revision;
    const noopKey = nextKey("noop");
    const noop1 = await ownerApi("/api/access/work", {
      roomId: ROOM_A,
      sessionId: LEAD,
      delegate: false,
      auto: false,
      accept: false,
      expectedRevision: curRev,
      idempotencyKey: noopKey,
    });
    expect((await view(workId)).state).toBe("completed");
    expect((await view(workId)).acceptances[0].status).toBe("active");

    // Same revision + same idempotencyKey replays cleanly
    const noop2 = await ownerApi("/api/access/work", {
      roomId: ROOM_A,
      sessionId: LEAD,
      delegate: false,
      auto: false,
      accept: false,
      expectedRevision: curRev,
      idempotencyKey: noopKey,
    });
    expect(noop2.replayed).toBe(true);
    expect(noop2.generation).toBe(noop1.generation);

    // Explicit revokeHistorical:true intentionally revokes historical support & invalidates acceptance
    // First confirm a Codex-only toggle on a codex-native retired coordinator preserves signed acceptance!
    const leadSession = started.runtime.bus.sessions.get(LEAD)!;
    const prevAdapter = leadSession.adapterId;
    leadSession.adapterId = "codex-native";
    try {
      const codexAccess = await access();
      const seat = codexAccess.codex.find((c: any) => c.sessionId === LEAD);
      expect(seat).toBeTruthy();
      expect(codexAccess.historicalPresetWorks?.[LEAD]).toBe(1);
      await ownerApi("/api/access/work", {
        roomId: ROOM_A,
        sessionId: LEAD,
        delegate: false,
        auto: false,
        accept: false,
        codex: { enabled: true, revision: seat.revision },
        expectedRevision: codexAccess.revision,
        idempotencyKey: nextKey("codex-only"),
      });
      expect((await view(workId)).state).toBe("completed");
      expect((await view(workId)).acceptances[0].status).toBe("active");
    } finally {
      leadSession.adapterId = prevAdapter;
    }

    const revBeforeExplicit = (await access()).revision;
    await ownerApi("/api/access/work", {
      roomId: ROOM_A,
      sessionId: LEAD,
      delegate: false,
      auto: false,
      accept: false,
      revokeHistorical: true,
      expectedRevision: revBeforeExplicit,
      idempotencyKey: nextKey("revhist"),
    });
    const afterRevoke = await view(workId);
    expect(afterRevoke.state).toBe("blocked");
    expect(afterRevoke.acceptances[0].status).toBe("invalidated");
  });

  it("historical signed acceptance survives 66+ independent Auto preset cycles and restart, and saving unchanged active preset preserves implicit plan autoDispatch", async () => {
    await setAuto(true, LEAD);
    const { workId, attemptId } = await startLocal(LEAD, "First signed work across 66 cycles");
    expect((await submitOut(workId, attemptId)).status).toBe(200);
    await signWork(workId, attemptId);
    expect((await view(workId)).state).toBe("completed");

    // 66 full OFF/ON cycles — must NEVER expire at cycle 65!
    for (let n = 1; n <= 66; n++) {
      if (n > 1) await setAuto(true, LEAD);
      await setAuto(false);
      if (n === 1 || n === 64 || n === 65 || n === 66) {
        const d = await view(workId);
        expect(d.state, `cycle ${n}`).toBe("completed");
        expect(d.acceptances[0]?.status, `cycle ${n}`).toBe("active");
        const acc = await own("work_results", { collection: "accepted", workId });
        expect(acc.results.length, `cycle ${n} results`).toBe(1);
      }
    }
    await reopen();
    expect((await view(workId)).state).toBe("completed");
    expect((await view(workId)).acceptances[0]?.status).toBe("active");

    // Unchanged active preset save MUST preserve presetId so implicit 2-step plan keeps auto-dispatching
    await setAuto(true, LEAD);
    for (const explicit of [false, true]) {
      const plan = await own("plan_set", {
        roomId: ROOM_A,
        objective: `Unchanged save check explicit=${explicit}`,
        ...(explicit ? { autoDispatch: true } : {}),
        steps: [
          { id: "first", title: "write", produces: ["out"], effect: "local", assignee: BUILDER },
          { id: "second", title: "audit", produces: ["review"], effect: "local", assignee: REVIEWER, inputs: [{ stepId: "first", item: "out" }] },
        ],
        idempotencyKey: nextKey("unchanged-plan"),
      });
      const before = await view(plan.workId);
      // Save exact same active preset (enabled: true, delegateSessionId: LEAD)
      await setAuto(true, LEAD);
      expect((await submitOut(plan.workId, before.steps[0].current)).status).toBe(200);
      await started.runtime.modules.tick();
      const after = await view(plan.workId);
      expect(after.steps[1].status, `explicit=${explicit} step 2 must auto-dispatch after unchanged preset save`).toBe(
        "assignment_sent",
      );
    }
  }, 25000);
  it("rejects a versionless stale client and preserves history across a preset switch", async () => {
    await setAuto(true);
    const { workId, attemptId } = await startLocal();
    await submitOut(workId, attemptId);
    await signWork(workId, attemptId);
    await setAuto(true, REVIEWER);
    const before = await access();
    const result = await setAuto(false);
    expect.soft(before.auto.impact).toEqual(result.impact);
    expect(result.impact.completedWorkCount).toBe(0);
    const revision = (await access()).revision;
    const stale = await req("/api/access/work", auth(), {
      roomId: ROOM_A, sessionId: LEAD, delegate: true, auto: true, accept: false,
    });
    expect.soft(stale.status).toBe(409);
    expect.soft((await access()).revision).toBe(revision);
    await reopen();
    expect(started.runtime.modules.grant(ROOM_A, LEAD)?.delegate).toBe(false);
    expect((await view(workId)).state).toBe("completed");
  });

  it("saving an unchanged preset preserves concurrent edits and replay across restart", async () => {
    await setAuto(true);
    const { revision } = await access();
    const command = {
      roomId: ROOM_A, mode: "auto_preset", enabled: true, delegateSessionId: LEAD,
      expectedRevision: revision, idempotencyKey: nextKey(),
    };
    const saved = await ownerApi("/api/access/work", command);
    expect(saved.revision).toBe(revision);
    await reopen();
    expect((await ownerApi("/api/access/work", command)).replayed).toBe(true);
    await ownerApi("/api/access/work", {
      roomId: ROOM_A, sessionId: LEAD, delegate: true, auto: true, accept: true, expectedRevision: revision,
    });
    expect(started.runtime.modules.grant(ROOM_A, LEAD)?.accept).toBe(true);
    expect((await access()).revision).not.toBe(revision);
  });

  it("search indexes only readable step titles, including after dispatch and restart", async () => {
    await setAuto(true);
    const other = "VEND4721";
    const { workId } = await own("plan_set", {
      roomId: ROOM_A, objective: "invoice verification", idempotencyKey: nextKey(),
      steps: [
        { id: "first", title: "count totals", produces: ["out"], effect: "local", assignee: BUILDER },
        { id: "second", title: other + " adjustment", produces: ["review"], effect: "local", assignee: REVIEWER,
          inputs: [{ stepId: "first", item: "out" }] },
      ],
    });
    const check = async (sent: boolean) => {
      const detail = await by(BUILDER, "work_get", { workId });
      expect(await detail.text()).not.toContain(other);
      for (const tool of ["work_episodes", "unified_search"]) {
        for (const ranked of [true, false]) {
          const search = async (actor: string, query: string) => {
            const reply = await by(actor, tool, { roomId: ROOM_A, query, ranked });
            expect(reply.status).toBe(200);
            const payload = await reply.json() as any;
            return (payload.groups ?? payload).episodes.filter((e: any) => e.workId === workId);
          };
          const visible = await search(BUILDER, "invoice");
          expect(visible).toHaveLength(1);
          expect(visible[0].snippet).toContain("count totals");
          expect.soft(JSON.stringify(visible)).not.toContain(other);
          expect.soft(await search(BUILDER, other)).toHaveLength(0);
          expect(await search(REVIEWER, other)).toHaveLength(sent ? 1 : 0);
        }
      }
    };
    await check(false);
    await submitOut(workId, (await view(workId)).steps[0].current);
    await started.runtime.modules.tick();
    await check(true);
    await reopen();
    await check(true);
  });

  it("keeps simultaneous room creations distinct in the workspace before and after restart", async () => {
    const titles = ["Billing", "Delivery", "Research", "Review"];
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const rooms = await Promise.all(titles.map(title => ownerApi("/api/rooms", { title })));
    clock.mockRestore();
    expect(new Set(rooms.map(room => room.id)).size).toBe(titles.length);
    const verify = async () => {
      const { conversations, roomAuto } = await ownerApi("/api/snapshot");
      for (const [i, room] of rooms.entries()) {
        expect(conversations).toContainEqual(expect.objectContaining({ id: room.id, title: titles[i], kind: "room" }));
        expect(roomAuto[room.id]).toBeDefined();
      }
    };
    await verify();
    await reopen();
    await verify();
  });

  it("preserves authorized work history on cancellation across literal, local and asynchronous search", async () => {
    await setAuto(true);
    const query = "verify local invoice amounts";
    const { workId, attemptId } = await startLocal(LEAD, query);
    expect((await submitOut(workId, attemptId)).status).toBe(200);
    const services = started.runtime.modules;
    const registry = services.service<import("./modules/learning/registry.js").Registry>("learning")!;
    await own("learning_configure", {
      expectedRevision: registry.runtime.policy.revision, enabled: ["memory", "individual", "team"],
      autoCapture: false, semantic: true, dailySteps: 800, idleSeconds: 60, paused: false,
    });
    const channels = (services as any).services as Map<string, unknown>;
    const rerank = vi.fn(async (_query: string, docs: string[]) => docs.map(() => 0.8));
    const semantic = { revision: "history", vectors: async (_query: string, docs: string[]) => docs.map(() => 0.9), rerank };
    for (const state of ["delivered", "cancelled"]) {
      if (state === "cancelled") {
        await own("work_control", { workId, expectedRevision: 1, action: "cancel", reason: "stop", idempotencyKey: nextKey() });
        expect((await own("work_results", { collection: "delivered", workId })).results).toEqual([]);
      }
      expect((await view(workId)).state).toBe(state);
      for (const actor of [BUILDER, REVIEWER, "user"]) {
        for (const tool of ["work_episodes", "unified_search"]) {
          for (const mode of ["literal", "local", "async"]) {
            if (mode === "async") channels.set("semantic", semantic);
            else channels.delete("semantic");
            const args = { query, roomId: ROOM_A, ranked: mode !== "literal" };
            const result = actor === "user" ? await own(tool, args) : await (await by(actor, tool, args)).json() as any;
            const hits = (result.groups ?? result).episodes.filter((ep: {workId: string}) => ep.workId === workId);
            expect.soft(hits, [state, actor, tool, mode].join(" ")).toHaveLength(actor === REVIEWER ? 0 : 1);
          }
        }
      }
      expect(rerank).toHaveBeenCalled();
      rerank.mockClear();
    }
    await started.runtime.bus.leaveRoom({ conversationId: ROOM_A, participantId: "p_builder" });
    for (const tool of ["work_episodes", "unified_search"]) {
      for (const ranked of [false, true]) {
        const response = await by(BUILDER, tool, { query, ranked });
        expect(response.ok).toBe(true);
        const result = await response.json() as any;
        expect((result.groups ?? result).episodes).not.toContainEqual(expect.objectContaining({ workId }));
      }
    }
  });
});
