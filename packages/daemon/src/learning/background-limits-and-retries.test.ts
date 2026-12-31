import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { runIsolated } from "@keelbay/adapters";
import { put } from "@keelbay/core";
import { bootstrapIntelligence } from "../bootstrap.js";
import { createRuntime, seedDemoRoom, type DaemonRuntime } from "../runtime.js";
import { startServer } from "../server.js";
import type { Registry } from "../modules/learning/registry.js";
import type { ProbeRecord } from "../modules/learning/study-tools.js";
import { createStudyToolSpecs, promptSectionKey } from "../modules/learning/study-tools.js";
import { canonicalWorkRoot } from "../modules/learning/gain-gate.js";
import { parseModelJson } from "../modules/learning/model-roles.js";

vi.mock("@keelbay/adapters", async (original) => ({
  ...(await original<typeof import("@keelbay/adapters")>()),
  runIsolated: vi.fn(),
}));

const executor = vi.mocked(runIsolated);
const helium = { provider: "antigravity", model: "gemini-2.5-flash", effort: "high" } as const;
const neon = { provider: "antigravity", model: "gemini-2.5-pro", effort: "high" } as const;
const terra = { provider: "codex", model: "gpt-5.4-mini", effort: "high" } as const;

let home: string;
let rt: DaemonRuntime | undefined;
let now: number;

function closeRt() {
  if (!rt) return;
  try {
    rt.modules.close();
  } finally {
    rt.store.close();
    rt = undefined;
  }
}

beforeEach(() => {
  executor.mockReset();
  now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  home = mkdtempSync(join(tmpdir(), "keelbay-w1-"));
  vi.stubEnv("KEELBAY_HOME", home);
  vi.stubEnv("KEELBAY_DISABLE_INTELLIGENCE", "");
});

afterEach(() => {
  closeRt();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("--off gate, Background control plane, permissions & revocation", () => {
  it("--off / KEELBAY_DISABLE_INTELLIGENCE=1 enforces hard unmount on an already-bootstrapped workspace while preserving disk policy", async () => {
    // 1. First normal boot: bootstrap intelligence and persist revision >= 1.
    rt = createRuntime({ native: () => [] });
    await seedDemoRoom(rt);
    const bootstrapped = bootstrapIntelligence(rt, {
      hosts: { codex: false, antigravity: true },
      semantic: { ready: false, reason: "missing_model_cache" },
    });
    expect(bootstrapped.applied).toBe(true);
    const regBefore = rt.modules.service<Registry>("learning")!;
    expect(regBefore.runtime.policy.revision).toBeGreaterThanOrEqual(1);
    expect(regBefore.runtime.policy.enabled).toEqual(["memory", "individual", "team"]);
    rt.persist();
    closeRt();

    // 2. Restart with KEELBAY_DISABLE_INTELLIGENCE=1 (and even KEELBAY_SEMANTIC_PYTHON set).
    vi.stubEnv("KEELBAY_DISABLE_INTELLIGENCE", "1");
    vi.stubEnv("KEELBAY_SEMANTIC_PYTHON", "/nonexistent/python3");
    const srv = await startServer(0, { native: () => [], autoIntelligence: true, seedDemo: true });
    try {
      const { runtime, port } = srv;
      for (const mod of ["learning", "memory", "individual", "team", "semantic", "agents"]) {
        expect(runtime.modules.has(mod)).toBe(false);
      }
      expect(runtime.modules.has("communication")).toBe(true);
      expect(runtime.modules.has("context")).toBe(true);
      expect(runtime.modules.has("work")).toBe(true);

      // Verify /api/modules and /api/snapshot succeed with 200 (0 404/500).
      const modRes = await fetch(`http://127.0.0.1:${port}/api/modules`);
      expect(modRes.status).toBe(200);
      const modJson = (await modRes.json()) as { modules: string[] };
      expect(modJson.modules).not.toContain("learning");
      expect(modJson.modules).not.toContain("memory");

      const code = runtime.bindings.issue().code;
      const conn = await fetch(`http://127.0.0.1:${port}/api/owner/connect`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: `http://127.0.0.1:${port}`,
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({ code }),
      });
      expect(conn.status).toBe(200);
      const cookie = conn.headers.get("set-cookie")!.split(";")[0]!;
      const snapRes = await fetch(`http://127.0.0.1:${port}/api/snapshot`, {
        headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin" },
      });
      expect(snapRes.status).toBe(200);
      const snapJson = (await snapRes.json()) as { modules: string[] };
      expect(snapJson.modules).not.toContain("learning");

      // Execute a full work cycle under --off: 0 model calls, 0 injections, 0 curator.* writes.
      const start = await runtime.modules.call("user", "keelbay_work_start", {
        roomId: "room_dev",
        assignee: "s_builder",
        effect: "local",
        requiredItems: ["result"],
        objective: "Confirm zero overhead in off mode for code Z-901",
        idempotencyKey: "off-work-1",
      }) as { workId: string; attemptId: string };
      const delivery = runtime.bus.deliveries.find(
        (d) =>
          d.recipientSessionId === "s_builder" &&
          runtime.modules.sourceMessage(d.messageId)?.dispatch?.ref === start.attemptId,
      )!;
      const origin = {
        id: delivery.submissionId!,
        messageId: delivery.messageId,
        assignment: start.attemptId,
        agentPin: null,
        allowed: ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit", "keelbay_read"],
      };
      const view = (await runtime.modules.call("s_builder", "keelbay_work_get", {}, undefined, origin)) as any;
      expect(view.steps[0].resources).toBeUndefined();
      await runtime.modules.call(
        "s_builder",
        "keelbay_work_submit",
        { ...view.steps[0].submission.arguments, items: [{ name: "result", text: "Z-901" }] },
        undefined,
        origin,
      );
      const work = (await runtime.modules.call("user", "keelbay_work_get", { workId: start.workId })) as any;
      await runtime.modules.call("user", "keelbay_work_accept", {
        workId: start.workId,
        expectedRevision: work.revision,
        selection: work.selection,
        note: "Verified cleanly",
      });
      now += 120_000;
      await runtime.tick();
      expect(executor).not.toHaveBeenCalled();
      expect(runtime.store.records("curator.regression_cases").size).toBe(0);
      expect(runtime.store.records("curator.regression_cases").size).toBe(0);
    } finally {
      await new Promise<void>((resolve) => {
        srv.server.close(() => resolve());
        srv.server.closeAllConnections();
      });
    }

    // 3. Normal restart restores saved policy losslessly from disk.
    vi.stubEnv("KEELBAY_DISABLE_INTELLIGENCE", "");
    rt = createRuntime({ native: () => [], hydrate: true });
    expect(rt.modules.has("learning")).toBe(true);
    const restored = rt.modules.service<Registry>("learning")!;
    expect(restored.runtime.policy.revision).toBeGreaterThanOrEqual(1);
    expect(restored.runtime.policy.enabled).toEqual(["memory", "individual", "team"]);
  });

  it("learning_probe survives multiple 5s ticks, serializes concurrent probes, cascades parent cancel, and probe:... citations verify", async () => {
    rt = createRuntime({ native: () => [] });
    await seedDemoRoom(rt);
    rt.persist();
    const call = async (op: string, args: object = {}, actor = "user"): Promise<any> =>
      rt!.modules.call(actor, "keelbay_" + op, args);
    const reg = () => rt!.modules.service<Registry>("learning")!;

    await call("learning_configure", {
      expectedRevision: 0,
      enabled: ["individual"],
      autoCapture: true,
      dailySteps: 100,
      idleSeconds: 1,
      paused: false,
      models: {
        dailyCalls: 50,
        perRoot: 10,
        timeoutSeconds: 60,
        bindings: {
          learning_evaluator: neon,
          learning_study: neon,
          review: neon,
          replay_execution: helium,
          replay_judge: neon,
        },
      },
    });

    // Create a completed work + feedback grant + assess + replay set, then run study with live probe across ticks.
    const started = await call("work_start", {
      roomId: "room_dev",
      assignee: "s_builder",
      effect: "local",
      requiredItems: ["result"],
      objective: "Calculate invoice total in integer cents for order B12",
      idempotencyKey: "probe-work-1",
    });
    const deliv = rt.bus.deliveries.find(
      (d) =>
        d.recipientSessionId === "s_builder" &&
        rt!.modules.sourceMessage(d.messageId)?.dispatch?.ref === started.attemptId,
    )!;
    const origin = {
      id: deliv.submissionId!,
      messageId: deliv.messageId,
      assignment: started.attemptId,
      agentPin: null,
      allowed: ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit", "keelbay_read"],
    };
    const wView = (await rt.modules.call("s_builder", "keelbay_work_get", {}, undefined, origin)) as any;
    await rt.modules.call(
      "s_builder",
      "keelbay_work_submit",
      { ...wView.steps[0].submission.arguments, items: [{ name: "result", text: "12.50" }] },
      undefined,
      origin,
    );
    const { message: fbMsg } = await rt.bus.send({
      conversationId: "room_dev",
      senderId: "user",
      target: { kind: "room", id: "room_dev" },
      text: "You returned dollars instead of integer cents for B12.",
      idempotencyKey: "probe-fb-1",
    });
    const row = (await call("search", { roomId: "room_dev", query: "B12" })).matches.find(
      (m: any) => m.messageId === fbMsg.id,
    );
    const sel = { source: "room_dev", refs: [row.ref], recipient: "s_builder", allowLearning: true, objective: "Assess B12" };
    const gp = await call("context_preview", sel);
    const grant = await call("context_grant", { selection: sel, preview: gp.preview, idempotencyKey: "probe-g1" });

    // 1. Run assess
    executor.mockImplementationOnce(async ({ prompt, authorize }) => {
      authorize("antigravity-local");
      const parsed = JSON.parse(prompt.split("\n").at(-1)!) as { records: { ref: string; phase: string; text: string }[] };
      const outRec = parsed.records.find((r) => r.phase === "attempt-1/output/result")!;
      return {
        ...neon,
        session: "s-assess",
        usage: { input: 100, output: 40 },
        text: JSON.stringify({
          hard: 2,
          align: 0,
          eff: 0,
          proc: 1,
          cause: "practice",
          mechanism: "wrong currency unit",
          finding: "Returned dollars 12.50 instead of integer cents.",
          first: { ref: outRec.ref, phase: outRec.phase, quote: "12.50" },
          counterevidence: [],
        }),
      };
    });
    const assessIntent = {
      operation: "assess",
      trigger: "feedback",
      workId: started.workId,
      attemptId: started.attemptId,
      grants: [grant.id],
    };
    const ap = await call("curator_preview", { intent: assessIntent });
    const aj = await call("curator_run", { intent: assessIntent, preview: ap.preview, immediate: true });
    now += 2000;
    await rt.modules.tick();
    await vi.waitFor(() => expect(reg().runtime.job(aj.id)?.state).toBe("finished"), { timeout: 4000 });

    // Create real unseen and protection-pool works so auto ReplaySet slots pass fail-closed revocation & pool checks
    const unseenW = await call("work_start", {
      roomId: "room_dev", assignee: "s_builder", effect: "local", requiredItems: ["result"],
      objective: "Calculate invoice total in integer cents for order B13", idempotencyKey: "probe-work-unseen-1",
    });
    let protWorkId = "";
    for (let i = 0; i < 30 && !protWorkId; i++) {
      const pw = await call("work_start", {
        roomId: "room_dev", assignee: "s_builder", effect: "local", requiredItems: ["result"],
        objective: `Summarize release notes for tag v1-${i}`, idempotencyKey: `probe-work-prot-${i}`,
      });
      if (reg().admission.effectivePool(canonicalWorkRoot(pw.workId)) === "protection") {
        await call("work_submit", { workId: pw.workId, attemptId: pw.attemptId, consumed: [], items: [{ name: "result", text: `Release notes summary v1-${i}` }], idempotencyKey: `probe-work-prot-sub-${i}` }, "s_builder");
        const pwView = await call("work_get", { workId: pw.workId });
        await call("work_accept", { workId: pw.workId, expectedRevision: pwView.revision, selection: pwView.selection, note: `Accepted release notes v1-${i}` });
        protWorkId = pw.workId;
      }
    }
    const frozenSet = reg().curator.replay.sets.freezeAuto({
      actor: "s_builder",
      room: "room_dev",
      cases: [
        {
          sourceId: `work:${started.workId}:src`,
          partition: "source",
          sample: { family: "currency-src", task: "Calculate invoice total in integer cents for order B12" },
        },
        {
          sourceId: `work:${unseenW.workId}:uns`,
          partition: "unseen",
          sample: { family: "currency-unseen", task: "Calculate invoice total in integer cents for order B13" },
        },
        {
          sourceId: `work:${protWorkId}:prt`,
          partition: "protection",
          sample: { family: "other", task: "Summarize release notes for tag v1" },
        },
      ],
    });

    // 2. Run study: study invokes TWO concurrent learning_probe calls over real scoped MCP server,
    // while multiple 5s ticks fire mid-probe!
    let maxConcurrentProbes = 0;
    let activeProbes = 0;
    let probeRefReturned = "";
    executor.mockImplementation(async (inv) => {
      inv.authorize("antigravity-local");
      if (inv.tools) {
        // Parent study invocation
        const client = new Client({ name: "study-test", version: "1.0.0" });
        await client.connect(new StreamableHTTPClientTransport(new URL(inv.tools.url)));
        try {
          // Launch 2 probes concurrently — Background must serialize them!
          const [r1, r2] = await Promise.all([
            client.callTool({
              name: "learning_probe",
              arguments: {
                feedback_ref: started.workId,
                node: "s_builder",
                kind: "playbook",
                content: "Always multiply dollar totals by 100 and return integer cents.",
              },
            }),
            client.callTool({
              name: "learning_probe",
              arguments: {
                feedback_ref: started.workId,
                node: "s_builder",
                by: "s_lead",
              },
            }),
          ]);
          const p1 = JSON.parse((r1.content as any)[0].text);
          const p2 = JSON.parse((r2.content as any)[0].text);
          expect(p1.probed).toBe(true);
          expect(p1.phase).toBe("probe");
          expect(p2.probed).toBe(true);
          probeRefReturned = p1.evidence_ref;
        } finally {
          await client.close();
        }
        return {
          ...neon,
          session: "s-study",
          usage: { input: 200, output: 120 },
          text: JSON.stringify({
            outcome: "propose",
            title: "Integer cents formatting",
            change: "local",
            alternatives: [
              {
                explanation: "Missing integer-cents rule",
                test: "Probe with cents rule succeeded",
                support: { ref: probeRefReturned, phase: "probe", quote: "1250" },
              },
              {
                explanation: "Task wording ambiguity",
                test: "Objective explicitly asked for integer cents",
                support: { ref: "S1", phase: "attempt-1/objective", quote: "integer cents" },
              },
            ],
            why: "Probe confirmed adding integer-cents rule fixes output from 12.50 to 1250.",
            predicts: "Future currency tasks emit integer cents.",
            boundary: "Tasks explicitly requesting formatted decimal strings.",
            method: {
              kind: "playbook",
              instructions: "Return monetary amounts in integer cents when requested.",
              applies: "Currency calculations requesting cents",
              excludes: "Display strings requesting decimal dollars",
              rules: [
                {
                  id: "integer-cents",
                  principle: "Convert monetary totals to integer cents when integer cents are requested.",
                  except: "Explicit decimal dollar output format.",
                  verify: "Confirm no decimal point in final integer cent value.",
                  stop: "Stop if currency unit is unspecified.",
                },
              ],
            },
          }),
        };
      }
      // Child probe invocation: hold across 3 simulated 5s ticks!
      activeProbes += 1;
      maxConcurrentProbes = Math.max(maxConcurrentProbes, activeProbes);
      try {
        for (let i = 0; i < 3; i++) {
          now += 5000;
          await rt!.modules.tick();
          await setImmediate();
        }
        return {
          ...helium,
          session: `s-probe-${activeProbes}-${Date.now()}`,
          usage: { input: 30, output: 15 },
          text: JSON.stringify({ result: "1250" }),
        };
      } finally {
        activeProbes -= 1;
      }
    });

    const studyIntent = { operation: "study", assessments: [ap.key], set: frozenSet.id };
    const sp = await call("curator_preview", { intent: studyIntent });
    const sj = await call("curator_run", { intent: studyIntent, preview: sp.preview, immediate: true });
    now += 2000;
    await rt.modules.tick();
    await vi.waitFor(
      () => {
        const cur = reg().runtime.job(sj.id);
        const probes = reg()
          .runtime.overview()
          .jobs.filter((j) => j.purpose === "learning_probe")
          .map((j) => ({ id: j.id, state: j.state, reason: j.reason, charge: j.model?.charge }));
        expect(
          cur?.state,
          JSON.stringify({ state: cur?.state, reason: cur?.reason, rejection: cur?.rejection, probes }),
        ).toBe("finished");
      },
      { timeout: 6000 },
    );

    expect(maxConcurrentProbes).toBe(1);
    const probeJobs = reg()
      .runtime.overview()
      .jobs.filter((j) => j.purpose === "learning_probe");
    expect(probeJobs).toHaveLength(2);
    expect(probeJobs.every((j) => j.state === "finished" && j.model?.charge === "recorded")).toBe(true);
    expect(reg().runtime.overview().unresolved).toBe(0);
    expect(probeRefReturned).toMatch(/^probe:/);
    // Probe citation in study record must also open cleanly via keelbay_curator_original!
    const reopened = await call("curator_original", { key: sp.key, index: 0 });
    expect(reopened.quote).toBe("1250");
  });

  it("inheritsScope blocks Project-Secret from Room-Public; learning_prompt blocks cross-room team/method leaks; probe(by) blocks DM cross-person", async () => {
    rt = createRuntime({ native: () => [] });
    await seedDemoRoom(rt);
    const call = async (op: string, args: object = {}, actor = "user"): Promise<any> =>
      rt!.modules.call(actor, "keelbay_" + op, args);
    const reg = () => rt!.modules.service<Registry>("learning")!;

    await call("learning_configure", {
      expectedRevision: 0,
      enabled: ["memory", "individual", "team"],
      sessionInheritance: true,
      dailySteps: 50,
      idleSeconds: 1,
      paused: false,
      models: {
        dailyCalls: 50,
        perRoot: 10,
        timeoutSeconds: 30,
        bindings: { learning_study: neon, replay_execution: helium },
      },
    });

    // Create a second room `room_public` (NOT in Project-Secret) and add s_builder + s_lead.
    rt.bus.createRoom({ id: "room_public", title: "Public Room", createdBy: "user" });
    await rt.bus.joinRoom({ conversationId: "room_public", participantId: "p_builder" });
    await rt.bus.joinRoom({ conversationId: "room_public", participantId: "p_lead" });
    rt.persist();

    // Create Project-Secret containing ONLY room_dev and s_builder (NOT room_public).
    const proj = await call("project_set", {
      title: "Project-Secret",
      sources: ["room_dev", "s_builder"],
    });
    const { message: secretMsg } = await rt.bus.send({
      conversationId: "room_dev",
      senderId: "user",
      target: { kind: "room", id: "room_dev" },
      text: "SECRET_TOKEN_ALPHA: always encrypt payloads with KMS-7.",
      idempotencyKey: "sec-msg-1",
    });
    const sRow = (await call("search", { roomId: "room_dev", query: "SECRET_TOKEN_ALPHA" })).matches.find(
      (m: any) => m.messageId === secretMsg.id,
    );
    const sel = {
      source: "room_dev",
      refs: [sRow.ref],
      recipient: "s_lead",
      projectId: proj.id,
      allowLearning: true,
      objective: "Secret rule",
    };
    const gp = await call("context_preview", sel);
    const gSecret = await call("context_grant", { selection: sel, preview: gp.preview, idempotencyKey: "sec-g1" });
    const prop = await call("memory_propose", {
      grants: [gSecret.id],
      kind: "decision",
      topic: "KMS-7 policy",
      content: "Always encrypt payloads with KMS-7.",
      scope: { kind: "project", id: proj.id },
    });
    await call("asset_decide", {
      assetId: prop.assetId,
      version: prop.id,
      hash: prop.hash,
      expectedRevision: prop.revision,
      action: "adopt",
      reason: "approved",
    });
    const secretVer = reg().version(prop.id)!;

    // s_builder is in Project-Secret via dm_s_builder, so in room_dev (in project) canRead is TRUE,
    // but in room_public (NOT in project) canRead MUST BE FALSE!
    expect(reg().canRead(secretVer, "s_builder", { roomId: "room_dev", projectId: proj.id })).toBe(true);
    expect(reg().canRead(secretVer, "s_builder", { roomId: "room_public" })).toBe(false);

    // DM / single-person session forbids cross-person `learning_probe(by)`!
    const dmSpecs = createStudyToolSpecs(
      reg(),
      {
        studyKey: "dm-study",
        allowedRefs: new Set(["dm-ref-1"]),
        workByRef: new Map([
          ["dm-ref-1", { actor: "s_builder", task: "Private DM task", roomId: "dm_s_builder", output: "out" }],
        ]),
        promptSectionsByRefNode: new Map([
          [
            promptSectionKey("dm-ref-1", "s_builder"),
            new Map([["platform_rules", { whose: "the platform's", text: "DM rules" }]]),
          ],
        ]),
      },
      new AbortController().signal,
      async () => {
        throw new Error("should_not_execute");
      },
    );
    const probeTool = dmSpecs.find((s) => s.name === "learning_probe")!;
    await expect(
      probeTool.handler({ feedback_ref: "dm-ref-1", node: "s_builder", by: "s_lead" }),
    ).rejects.toThrow("unauthorized_member");

    // Non-execution route check: removing replay_execution hides learning_probe so learning_study can never be smuggled.
    const curRev = reg().runtime.policy.revision;
    await call("learning_configure", {
      expectedRevision: curRev,
      enabled: ["individual"],
      dailySteps: 50,
      idleSeconds: 1,
      paused: false,
      models: { dailyCalls: 50, perRoot: 10, timeoutSeconds: 30, bindings: { learning_study: neon } },
    });
    const noProbeSpecs = createStudyToolSpecs(
      reg(),
      {
        studyKey: "no-probe",
        allowedRefs: new Set(["w1"]),
        workByRef: new Map([["w1", { actor: "s_builder", task: "t", roomId: "room_dev", output: "o" }]]),
        promptSectionsByRefNode: new Map(),
      },
      new AbortController().signal,
      async () => {
        throw new Error("unreachable");
      },
    );
    expect(noProbeSpecs.map((s) => s.name)).toEqual(["learning_prompt"]);
  });

  it("perRoot isolates replay tickets (Skill v10 / 4-author Team), calibration skips dailySteps, transient failure retries up to 2x, and store.records live cache rolls back cleanly", async () => {
    rt = createRuntime({ native: () => [] });
    await seedDemoRoom(rt);
    const reg = rt.modules.service<Registry>("learning")!;
    const bg = reg.runtime;

    // 1. Live Map cache + LIFO rollback safety
    const map1 = rt.store.records<{ v: number }>("test.cache");
    const map2 = rt.store.records<{ v: number }>("test.cache");
    expect(map1).toBe(map2);
    rt.store.command(rt.bus, (tx) => {
      rt!.store.putRecord(tx, "test.cache", "k1", { v: 1 });
      put(tx, map1, "k1", { v: 1 });
    });
    expect(map1.get("k1")?.v).toBe(1);
    expect(() =>
      rt!.store.command(rt!.bus, (tx) => {
        rt!.store.putRecord(tx, "test.cache", "k1", { v: 2 });
        put(tx, map1, "k1", { v: 2 });
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(map1.get("k1")?.v).toBe(1);

    // 2. perRoot scoped per (root, ticketId) for replay so Skill v1..v10 on same root never collides
    bg.configure({
      expectedRevision: 0,
      enabled: ["individual"],
      dailySteps: 0, // Scheme A unified hard budget: dailySteps: 0 MUST block calibration too!
      idleSeconds: 1,
      paused: false,
      models: {
        dailyCalls: 300,
        perRoot: 16,
        timeoutSeconds: 30,
        bindings: { replay_execution: terra, replay_judge: neon, verify: terra },
      },
    });
    const sharedRoot = "same-protection-root";
    const today = new Date(now).toISOString().slice(0, 10);
    // Simulate 10 replay tickets (v1..v10), 14 recorded calls per ticket = 140 total on same root
    const jobs = rt.store.records<any>("learning.jobs");
    rt.store.command(rt.bus, (tx) => {
      for (let ver = 1; ver <= 10; ver++) {
        for (let s = 0; s < 14; s++) {
          const jid = `replay-v${ver}-s${s}`;
          const j = {
            id: jid,
            mode: "individual",
            purpose: "replay_execution",
            refs: ["replay/v1", `ticket-v${ver}`, String(s)],
            cursor: 1,
            steps: 1,
            startEpoch: 1,
            provider: "isolated-model",
            account: "native",
            createdAt: new Date(now).toISOString(),
            state: "finished",
            model: {
              mode: "individual",
              role: "replay_execution",
              refs: ["replay/v1", `ticket-v${ver}`, String(s)],
              key: jid,
              root: sharedRoot,
              route: terra,
              revision: 1,
              inputHash: "h",
              authorization: "a",
              lease: { id: `l-${jid}`, day: today, until: now + 30000 },
              charge: "recorded",
            },
          };
          rt!.store.putRecord(tx, "learning.jobs", jid, j);
          put(tx, jobs, jid, j);
        }
      }
    });
    // Ticket v11 on the exact same root MUST still have full capacity (0 < 16)!
    expect(
      (bg as any).capacity({
        mode: "individual",
        role: "replay_execution",
        refs: ["replay/v1", "ticket-v11", "0"],
        key: "k-v11",
        root: sharedRoot,
        route: terra,
        revision: 1,
        inputHash: "h",
        authorization: "a",
      }),
    ).toBe(true);
    // Ticket v10 already has 14/16 -> still has room for 2 more, and under Scheme A unified hard budget,
    // calibration is blocked when dailySteps === 0 (zero implicit bypass!).
    expect((bg as any).constraint("individual", true, ["calibration/v2", "0", "first"])?.reason).toBe("daily_budget");

    // 3. Transient failure bounded retry (2 retries allowed after initial failure)
    bg.configure({
      expectedRevision: bg.policy.revision,
      enabled: ["memory"],
      dailySteps: 20,
      idleSeconds: 1,
      paused: false,
      models: { dailyCalls: 300, perRoot: 10, timeoutSeconds: 30, bindings: { verify: terra } },
    });
    const { message } = await rt.bus.send({
      conversationId: "room_dev",
      senderId: "user",
      target: { kind: "room", id: "room_dev" },
      text: "Verify transient retry for T-88.",
      idempotencyKey: "retry-msg",
    });
    const mRow = (await rt.modules.call("user", "keelbay_search", { roomId: "room_dev", query: "T-88" }) as any).matches.find(
      (m: any) => m.messageId === message.id,
    );
    const sel = { source: "room_dev", refs: [mRow.ref], recipient: "s_builder", allowLearning: true, objective: "Retry test" };
    const gp = (await rt.modules.call("user", "keelbay_context_preview", sel)) as any;
    const grant = (await rt.modules.call("user", "keelbay_context_grant", { selection: sel, preview: gp.preview, idempotencyKey: "retry-g" })) as any;

    // Attempt 1 fails with transient error (`model_unavailable`), Attempt 2 succeeds!
    executor
      .mockImplementationOnce(async () => {
        throw new Error("transient_network_drop");
      })
      .mockImplementationOnce(async ({ prompt, authorize }) => {
        authorize("acc");
        const { source } = JSON.parse(prompt.split("\n").at(-1)!);
        return {
          ...terra,
          session: "s2",
          turn: "t2",
          usage: { input: 10, output: 10 },
          text: JSON.stringify({ source, quote: "Verify transient retry for T-88." }),
        };
      });

    const req = { grantId: grant.id, idempotencyKey: "retry-k" };
    const prev1 = (await rt.modules.call("user", "keelbay_learning_verify_preview", req)) as any;
    const job1 = (await rt.modules.call("user", "keelbay_learning_verify", { ...req, preview: prev1.preview })) as any;
    now += 2000;
    await rt.modules.tick();
    await vi.waitFor(() => expect(bg.job(job1.id)?.state).toBe("failed"), { timeout: 3000 });
    expect(bg.job(job1.id)?.reason).toBe("model_unavailable");
    expect(bg.canRetryKey(job1.model.key)).toBe(true);

    // Re-scheduling the SAME key creates a retry job instead of locking forever!
    const job2 = (await rt.modules.call("user", "keelbay_learning_verify", { ...req, preview: prev1.preview })) as any;
    expect(job2.id).not.toBe(job1.id);
    now += 5000;
    await rt.modules.tick();
    await vi.waitFor(() => expect(bg.job(job2.id)?.state).toBe("finished"), { timeout: 3000 });
    expect(bg.byKey(job1.model.key)?.id).toBe(job2.id);
  });

  it("eraseOnRevocation sweeps curator.probes, curator.reruns, curator.feedback, curator.mechanisms, curator.platform_issues, curator.regression_cases & curator.regression_runs", async () => {
    rt = createRuntime({ native: () => [] });
    await seedDemoRoom(rt);
    const reg = rt.modules.service<Registry>("learning")!;
    const { store, bus } = rt;

    // Seed rows bound to s_reviewer, then archive s_reviewer to trigger revocation sweep across all collections!
    const probes = store.records<ProbeRecord>("curator.probes");
    const feedback = store.records<any>("curator.feedback");
    const mechanisms = store.records<any>("curator.mechanisms");
    const regCases = store.records<any>("curator.regression_cases");
    const regRuns = store.records<any>("curator.regression_runs");
    store.command(bus, (tx) => {
      const probe: ProbeRecord = {
        ref: "probe:deadbeef00000001",
        studyKey: "missing-study",
        feedbackRef: "w-rev",
        node: "s_reviewer",
        trial: { kind: "playbook", content: "secret content" },
        baselineAnswer: "sensitive base",
        trialAnswer: "sensitive trial",
        accounting: { jobIds: [], provider: "antigravity", model: "gemini-2.5-flash", effort: "high", session: "s", durationMs: 1, callsCharged: 1 },
        at: new Date(now).toISOString(),
      };
      store.putRecord(tx, "curator.probes", probe.ref, probe);
      put(tx, probes, probe.ref, probe);

      const fb = {
        key: "fb-rev",
        conversationId: "room_dev",
        messageId: "m1",
        messageKey: "mk1",
        actor: "s_reviewer",
        kind: "correction",
        reason: "sensitive feedback",
        at: new Date(now).toISOString(),
      };
      store.putRecord(tx, "curator.feedback", fb.key, fb);
      put(tx, feedback, fb.key, fb);

      const mech = {
        id: "mech-rev",
        layer: "individual",
        actor: "s_reviewer",
        scopeKey: "room:room_dev",
        cause: "practice",
        canonical: "sensitive defect",
        aliases: [],
        components: { hard: 2, align: 0, eff: 0, proc: 0 },
        roots: ["r1"],
        assessmentKeys: [],
        status: "pooling",
        emptyStreak: 0,
        updatedAt: new Date(now).toISOString(),
      };
      store.putRecord(tx, "curator.mechanisms", mech.id, mech);
      put(tx, mechanisms, mech.id, mech);

      const rc = reg.curator.regression.enrollCase(tx, {
        root: "rev-root-1",
        family: "rev-fam",
        actor: "s_reviewer",
        roomId: "room_dev",
        source: "went_well",
        task: "Sensitive task body",
        ruleVersion: "judge/v2",
      });
      reg.curator.regression.recordRun(tx, {
        case: rc!.id,
        family: "rev-fam",
        arm: "parent",
        repeat: 1,
        hard: 1,
        soft: 0,
        forbidden: {},
      });
    });
    expect(probes.size).toBe(1);
    expect(feedback.size).toBe(1);
    expect(mechanisms.size).toBe(1);
    expect(regCases.size).toBe(1);
    expect(regRuns.size).toBe(1);

    // Archive s_reviewer -> triggers revocation sweep on tick()!
    bus.updateSession({ sessionId: "s_reviewer", archived: true });
    await rt.modules.tick();
    await rt.modules.tick();

    expect(store.records("curator.probes").size).toBe(0);
    expect(store.records("curator.feedback").size).toBe(0);
    expect(store.records("curator.mechanisms").size).toBe(0);
    expect(store.records("curator.regression_cases").size).toBe(0);
    expect(store.records("curator.regression_runs").size).toBe(0);
  });

  it("sqlite-snapshot rolls back lazy-loaded recordMaps on tx abort, and work-lifecycle.save passes real previous to history.track", async () => {
    rt = createRuntime({ native: () => [] });
    await seedDemoRoom(rt);
    const { store, bus } = rt;

    // 1. Lazy-load inside a transaction that rolls back -> ghost row MUST NOT survive in cached Map!
    expect(() =>
      store.tx.run((tx) => {
        store.putRecord(tx, "ghost.scope", "g1", { leaked: true });
        const snap = store.records<{ leaked: boolean }>("ghost.scope");
        expect(snap.get("g1")?.leaked).toBe(true);
        throw new Error("force_rollback");
      }),
    ).toThrow("force_rollback");
    expect(store.records("ghost.scope").size).toBe(0);

    // 2. work-lifecycle.save captures `previous` BEFORE `store.putRecord` mutates the live Map,
    //    so cancelling/submitting removes the closed attempt from WorkHistory.open!
    const created = (await rt.modules.call("user", "keelbay_work_start", {
      roomId: "room_dev",
      assignee: "s_builder",
      effect: "local",
      objective: "Track history open map accurately",
      requiredItems: ["result"],
      idempotencyKey: "a1-hist-1",
    })) as { workId: string; attemptId: string };
    const workMod = rt.modules.service<any>("work");
    expect(workMod.history.assignment("s_builder", created.attemptId)).toBeTruthy();

    await rt.modules.call("user", "keelbay_work_control", {
      workId: created.workId,
      expectedRevision: 1,
      action: "cancel",
      reason: "done",
      idempotencyKey: "a1-hist-cancel",
    });
    expect(workMod.history.assignment("s_builder", created.attemptId)).toBeUndefined();
    expect(bus.sessions.has("s_builder")).toBe(true);
  });

  it("MAX_FORMAT_RETRIES: allows 1 bounded retry for invalid_json on replay_execution and 0 retries for semantic rejections", async () => {
    rt = createRuntime({ native: () => [] });
    await seedDemoRoom(rt);
    const reg = rt.modules.service<Registry>("learning")!;
    const sched = reg.runtime;
    const mkJob = (id: string, key: string, purpose: string, rejection: string) => ({
      id,
      mode: "individual" as const,
      purpose,
      refs: ["replay/v1", "t1", "0"],
      state: "failed" as const,
      steps: 1,
      cursor: 0,
      provider: "isolated-model" as const,
      account: "native",
      startEpoch: 1,
      createdAt: new Date().toISOString(),
      reason: "model_result_rejected",
      rejection,
      model: {
        mode: "individual" as const,
        refs: ["replay/v1", "t1", "0"],
        role: purpose,
        key,
        root: "r1",
        route: helium,
        revision: 1,
        inputHash: "a".repeat(64),
        authorization: "b".repeat(64),
      },
    });
    const tasksMap = (sched as any).tasks as Map<string, any>;
    tasksMap.set("j-fmt-1", mkJob("j-fmt-1", "k-fmt", "replay_execution", "invalid_json"));
    expect(sched.canRetryKey("k-fmt")).toBe(true);
    tasksMap.set("j-fmt-2", mkJob("j-fmt-2", "k-fmt", "replay_execution", "invalid_json"));
    expect(sched.canRetryKey("k-fmt")).toBe(false);

    tasksMap.set("j-sem-1", mkJob("j-sem-1", "k-sem", "learning_study", "edit_budget_exceeded"));
    expect(sched.canRetryKey("k-sem")).toBe(false);
    tasksMap.set("j-sem-2", mkJob("j-sem-2", "k-sem2", "replay_execution", "outside_only_poisoning_blocked"));
    expect(sched.canRetryKey("k-sem2")).toBe(false);
  });

  it("parseModelJson: strips only redundant trailing closing braces after one balanced top-level object", () => {
    expect(parseModelJson('{"a":1}')).toEqual({ a: 1 });
    expect(parseModelJson('{"a":1}}')).toEqual({ a: 1 });
    expect(parseModelJson('{"a":1}}  \n }')).toEqual({ a: 1 });
    expect(parseModelJson('{"a":"}","b":"\\\\"}}')).toEqual({ a: "}", b: "\\" });
    expect(parseModelJson('```json\n{"a":1}}\n```')).toEqual({ a: 1 });

    expect(() => parseModelJson('{"a":1}{"b":2}')).toThrow(SyntaxError);
    expect(() => parseModelJson('{"a":1} extra')).toThrow(SyntaxError);
    expect(() => parseModelJson('{"a":"x\ny"}}')).toThrow(SyntaxError);
    expect(() => parseModelJson('{"a":1')).toThrow(SyntaxError);
    expect(() => parseModelJson('["a"]}')).toThrow(SyntaxError);
    expect(() => parseModelJson('{invalid}}')).toThrow(SyntaxError);
  });
});
