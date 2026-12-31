import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createRuntime, seedDemoRoom, type DaemonRuntime } from "./runtime.js";
import { startServer } from "./server.js";
import { ContextCompiler } from "./modules/context-compiler.js";
import { constraints, isNaturalLanguageQuery, rankVisible } from "./modules/retrieval.js";
import { SemanticUnavailableError } from "./modules/semantic.js";
import { exactRecall, relevanceScore, type Supply } from "./modules/host-contract.js";
import type { Registry } from "./modules/learning/registry.js";
import type { MemoryMaintainer } from "./modules/learning/memory-maintainer.js";
import { routes } from "./modules/learning/model-roles.js";
import { runIsolated } from "@keelbay/adapters";
import { serializeWithMcpBudget, createKeelbayServer, KeelbayClient } from "@keelbay/mcp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

vi.mock("@keelbay/adapters", async (original) => ({
  ...(await original<typeof import("@keelbay/adapters")>()),
  runIsolated: vi.fn(),
}));
const model = vi.mocked(runIsolated);

const key = () => randomUUID();
const pin = (v: any) => ({ assetId: v.assetId, version: v.id, hash: v.hash, expectedRevision: v.revision });
const pyWorkerPath = resolve(fileURLToPath(new URL("./modules/semantic-mlx.py", import.meta.url)));

describe("Memory, Retrieval, MLX, Episodes & MCP root-cause closure", () => {
  let home: string;
  let rt: DaemonRuntime;

  beforeEach(() => {
    process.env.KEELBAY_LIVE_AUTH_CALLS = "0";
    home = mkdtempSync(join(tmpdir(), "keelbay-d2-"));
    rt = createRuntime({ home });
    seedDemoRoom(rt);
    model.mockReset();
  });

  afterEach(() => {
    try {
      rt.store.close();
    } catch {
      /* ignore */
    }
    rmSync(home, { recursive: true, force: true });
  });

  const call = async (name: string, args: Record<string, unknown> = {}, who = "user"): Promise<any> =>
    rt.modules.call(who, "keelbay_" + name, args);
  const reg = () => rt.modules.service<Registry>("learning")!;
  const maint = () => rt.modules.service<MemoryMaintainer>("memory")!;

  async function enableLearning(extra: Record<string, unknown> = {}) {
    const ov = await call("learning_overview");
    await call("learning_configure", {
      expectedRevision: ov.policy.revision,
      enabled: ["memory", "individual", "team"],
      dailySteps: 40,
      idleSeconds: 1,
      paused: false,
      autoCapture: true,
      backfill: "on",
      maintenance: "on",
      models: {
        dailyCalls: 40,
        perRoot: 10,
        timeoutSeconds: 60,
        bindings: {
          memory_backfill: routes.memory_backfill[0]!,
          memory_maintenance: routes.memory_maintenance[0]!,
          learning_study: routes.learning_study[0]!,
          adoption_reflection: routes.adoption_reflection[0]!,
        },
      },
      ...extra,
    });
  }

  async function sendAndGrant(roomId: string, text: string, recipient: string) {
    const { message } = await rt.bus.send({
      conversationId: roomId,
      target: { kind: "participant", id: "user" },
      source: "user",
      senderId: "user",
      text,
      idempotencyKey: key(),
    });
    const matches = (await call("search", { roomId, query: "" })).matches;
    const row = matches.find((m: any) => m.messageId === message.id);
    const selection = { refs: [row.ref], recipient, source: roomId, allowLearning: true, objective: "D2 record" };
    const { preview } = await call("context_preview", selection);
    const g = await call("context_grant", { selection, preview, idempotencyKey: key() });
    return { grantId: g.id as string, messageId: message.id as string };
  }

  it("multi-agent maintenance enforces whole-batch non-empty reader intersection, cross-age topical neighborhood, and per-item backfill quote resilience", async () => {
    await enableLearning();

    // Create 3 memories forming the classic pairwise-connected / empty-triple-intersection counter-example:
    // M_ab: readers = {s_builder, s_lead}
    // M_a:  readers = {s_builder}
    // M_b:  readers = {s_lead}
    const gA1 = (await sendAndGrant("room_dev", "Shared invoice rounding rule for both builder and lead.", "s_builder")).grantId;
    const gB1 = (await sendAndGrant("room_dev", "Shared invoice rounding rule for both builder and lead.", "s_lead")).grantId;
    const sharedMsg = await rt.bus.send({
      conversationId: "room_dev",
      target: { kind: "participant", id: "user" },
      source: "user",
      senderId: "user",
      text: "Both builder and lead must format invoice totals to two decimals.",
      idempotencyKey: key(),
    });
    const rowShared = (await call("search", { roomId: "room_dev", query: "" })).matches.find(
      (m: any) => m.messageId === sharedMsg.message.id,
    );
    const grantFor = async (recipient: string) => {
      const selection = { refs: [rowShared.ref], recipient, source: "room_dev", allowLearning: true, objective: "Shared" };
      const { preview } = await call("context_preview", selection);
      return (await call("context_grant", { selection, preview, idempotencyKey: key() })).id as string;
    };
    const gSharedA = await grantFor("s_builder");
    const gSharedB = await grantFor("s_lead");

    // 1) Older topical neighbor for s_builder (same topic family "invoice-rounding")
    const gOldA = (
      await sendAndGrant("room_dev", "Always use half-even invoice rounding for tax totals.", "s_builder")
    ).grantId;
    const mOldA = await call("memory_propose", {
      kind: "fact",
      topic: "invoice-rounding-tax",
      scope: { kind: "session", id: "s_builder" },
      grants: [gOldA],
      content: "Always use half-even invoice rounding for tax totals.",
    });
    await call("asset_decide", { ...pin(mOldA), action: "adopt", reason: "ok" });

    // 2) Insert 13 newer unrelated filler memories for s_builder so pure recency (`slice(0, 12)`) drops mOldA!
    for (let i = 0; i < 13; i++) {
      const gFill = (
        await sendAndGrant("room_dev", `Unrelated deployment checklist item number ${i} for servers.`, "s_builder")
      ).grantId;
      const mFill = await call("memory_propose", {
        kind: "fact",
        topic: `deploy-server-${i}`,
        scope: { kind: "session", id: "s_builder" },
        grants: [gFill],
        content: `Unrelated deployment checklist item number ${i} for servers.`,
      });
      await call("asset_decide", { ...pin(mFill), action: "adopt", reason: "ok" });
    }

    // 3) Private memory ONLY for s_lead (`{lead}`) and private memory ONLY for s_builder (`{builder}`)
    const mOnlyLead = await call("memory_propose", {
      kind: "fact",
      topic: "invoice-rounding-lead",
      scope: { kind: "session", id: "s_lead" },
      grants: [gB1],
      content: "Shared invoice rounding rule for both builder and lead.",
    });
    await call("asset_decide", { ...pin(mOnlyLead), action: "adopt", reason: "ok" });

    const mOnlyBuilder = await call("memory_propose", {
      kind: "fact",
      topic: "invoice-rounding-builder",
      scope: { kind: "session", id: "s_builder" },
      grants: [gA1],
      content: "Shared invoice rounding rule for both builder and lead.",
    });
    await call("asset_decide", { ...pin(mOnlyBuilder), action: "adopt", reason: "ok" });

    // 4) Anchor memory shared by BOTH `{builder, lead}` — created LAST so it becomes the newest anchor!
    const mShared = await call("memory_propose", {
      kind: "fact",
      topic: "invoice-rounding-shared",
      scope: { kind: "room", id: "room_dev" },
      grants: [gSharedA, gSharedB],
      content: "Both builder and lead must format invoice totals to two decimals.",
    });
    await call("asset_decide", { ...pin(mShared), action: "adopt", reason: "ok" });

    // Trigger maintenance via real noteUnreached + flush(true)
    rt.store.command(rt.bus, (tx) => {
      maint().flagUnreached(tx, [mShared.id]);
    });
    const flushed = maint().autoCapture.flush(true);
    expect(flushed.scheduledMaintenance).toBe(1);

    const maintJob = reg()
      .runtime.overview()
      .jobs.find((j) => j.model?.role === "memory_maintenance")!;
    expect(maintJob).toBeTruthy();
    const refs = maintJob.model!.refs;
    // Must include anchor `mShared` AND never mix both `mOnlyBuilder` and `mOnlyLead` into an empty intersection!
    expect(refs).toContain(mShared.id);
    expect(refs.includes(mOnlyBuilder.id) && refs.includes(mOnlyLead.id)).toBe(false);
    // Whole-batch reader intersection must be strictly non-empty!
    const versions = refs.map((id) => reg().version(id)!);
    const allReaders = new Set(versions.flatMap((v) => v.readers.map((t) => t.id)));
    const commonReaders = [...allReaders].filter((reader) =>
      versions.every((v) => v.readers.some((t) => t.id === reader) || reg().canRead(v, reader)),
    );
    expect(commonReaders.length).toBeGreaterThan(0);
    // Cross-age topical neighborhood: if `s_builder` is in commonReaders, old topical neighbor `mOldA` MUST be pulled in despite 13 newer unrelated memories!
    if (commonReaders.includes("s_builder")) {
      expect(refs).toContain(mOldA.id);
    }

    // 5) Per-item backfill quote resilience: 1 valid quote + 1 invalid quote keeps the valid entry instead of rolling back everything!
    const gRes = (
      await sendAndGrant(
        "room_dev",
        "Always include ISO-8601 UTC timestamps in exported CSV headers.",
        "s_builder",
      )
    ).grantId;
    const reqArgs = { operation: "memory_backfill", refs: [gRes], idempotencyKey: key() };
    const preview = await call("memory_curate_preview", reqArgs);
    // Cancel earlier queued background jobs so our explicit backfill job executes next.
    for (const qj of reg().runtime.overview().jobs.filter((j) => j.state === "queued")) {
      await call("learning_stop", { jobId: qj.id });
    }
    const job = await call("memory_curate", { model: { ...reqArgs, preview: preview.preview }, immediate: true });
    model.mockImplementationOnce(async ({ route, authorize }) => {
      authorize("account");
      return {
        ...route,
        session: key(),
        turn: key(),
        text: JSON.stringify({
          entries: [
            {
              kind: "fact",
              topic: "csv-timestamps",
              source: "S1",
              quote: "Always include ISO-8601 UTC timestamps in exported CSV headers.",
            },
            {
              kind: "fact",
              topic: "hallucinated-rule",
              source: "S1",
              quote: "This sentence does not exist anywhere in the source text.",
            },
          ],
        }),
        usage: { input: 50, output: 30 },
      };
    });
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    await vi.waitFor(() => expect(reg().runtime.job(job.id)?.state).toBe("finished"));
    const findings = await call("memory_findings", { jobId: job.id });
    expect((findings.autoAdopted?.length ?? 0) + (findings.candidates?.length ?? 0)).toBeGreaterThanOrEqual(1);
    expect(findings.skippedInvalidQuotes?.length).toBe(1);
  });

  it("worknote capture supports multi-executor Works and maintains a monotonic lastSeq cursor", async () => {
    await enableLearning();

    // Multi-executor Work owned by user: step 1 -> @builder, step 2 -> @reviewer (via keelbay_plan_set)
    const w = await call("plan_set", {
      roomId: "room_dev",
      objective: "Produce and review quarterly invoice reconciliation",
      autoDispatch: false,
      steps: [
        { id: "s1", title: "Build report", assignee: "@builder", effect: "local", produces: ["report"] },
        {
          id: "s2",
          title: "Review report",
          assignee: "@reviewer",
          effect: "local",
          inputs: [{ stepId: "s1", item: "report" }],
          produces: ["review"],
        },
      ],
      idempotencyKey: key(),
    });
    await call("work_dispatch", { workId: w.workId, expectedRevision: w.revision, stepId: "s1", idempotencyKey: key() });
    const firstView = await call("work_get", { workId: w.workId }, "s_builder");
    const att1 = firstView.steps[0].attempt.id;
    await call(
      "work_submit",
      {
        workId: w.workId,
        attemptId: att1,
        items: [{ name: "report", text: "Draft quarterly totals without currency column." }],
        idempotencyKey: key(),
      },
      "s_builder",
    );
    // User redoes step 1 with substantive feedback (redo note for s_builder)
    const afterS1 = await call("work_get", { workId: w.workId });
    await call("work_dispatch", {
      workId: w.workId,
      expectedRevision: afterS1.revision,
      stepId: "s1",
      retryOf: att1,
      reason: "Always include explicit ISO currency codes on every invoice reconciliation row.",
      idempotencyKey: key(),
    });
    const afterRedo = await call("work_get", { workId: w.workId }, "s_builder");
    const att1b = afterRedo.steps[0].attempt.id;
    await call(
      "work_submit",
      {
        workId: w.workId,
        attemptId: att1b,
        items: [{ name: "report", text: "USD 120.00 reconciled." }],
        idempotencyKey: key(),
      },
      "s_builder",
    );
    const afterS1b = await call("work_get", { workId: w.workId });
    await call("work_dispatch", {
      workId: w.workId,
      expectedRevision: afterS1b.revision,
      stepId: "s2",
      idempotencyKey: key(),
    });
    const step2View = await call("work_get", { workId: w.workId }, "s_reviewer");
    const att2 = step2View.steps[0].attempt.id;
    const consumed2 = step2View.steps[0].submission?.arguments?.consumed ?? [];
    await call(
      "work_submit",
      {
        workId: w.workId,
        attemptId: att2,
        consumed: consumed2,
        items: [{ name: "review", text: "Verified USD 120.00 reconciliation." }],
        idempotencyKey: key(),
      },
      "s_reviewer",
    );
    // User accepts the multi-executor work with substantive acceptance note
    const fullWork = await call("work_get", { workId: w.workId });
    await call("work_accept", {
      workId: w.workId,
      expectedRevision: fullWork.revision,
      attemptIds: [att1b, att2],
      idempotencyKey: key(),
      note: "Keep ISO currency codes and reviewer verification signoff on every quarterly ledger.",
    });

    const flushed = maint().autoCapture.flush(true);
    expect(flushed.scheduledBackfill).toBeGreaterThanOrEqual(2);

    const wms = [...rt.store.records<any>("memory.watermarks").values()].filter((wm) => wm.sourceKind === "worknote");
    const recipients = wms.map((wm) => wm.recipient).sort();
    expect(recipients).toContain("s_builder");
    expect(recipients).toContain("s_reviewer");
    // Monotonic lastSeq cursor must advance above 0 (never hardcoded 0).
    for (const wm of wms) {
      expect(wm.lastSeq).toBeGreaterThan(0);
    }
  });

  it("UserCard strictly preserves personal privacy boundary across rooms, Coordinators, handoffs, promotion, and research", async () => {
    await enableLearning();

    const ucSharedMsg = await rt.bus.send({
      conversationId: "room_dev",
      target: { kind: "participant", id: "user" },
      source: "user",
      senderId: "user",
      text: "Prefer compact bullet lists with bold lead-ins.",
      idempotencyKey: key(),
    });
    const ucRow = (await call("search", { roomId: "room_dev", query: "" })).matches.find(
      (m: any) => m.messageId === ucSharedMsg.message.id,
    );
    const grantUc = async (recipient: string) => {
      const selection = { refs: [ucRow.ref], recipient, source: "room_dev", allowLearning: true, objective: "D2 UC" };
      const { preview } = await call("context_preview", selection);
      return (await call("context_grant", { selection, preview, idempotencyKey: key() })).id as string;
    };
    const gSession = await grantUc("s_builder");
    const gLead = await grantUc("s_lead");

    // 1) Multi-reader, multi-member room, workspace, and project UserCard proposals MUST ALL be rejected (`usercard_private_only`).
    await expect(
      call("memory_propose", {
        kind: "usercard",
        topic: "usercard",
        scope: { kind: "room", id: "room_dev" },
        grants: [gSession, gLead],
        content: "Prefer compact bullet lists with bold lead-ins.",
      }),
    ).rejects.toThrow("usercard_private_only");
    await expect(
      call("memory_propose", {
        kind: "usercard",
        topic: "usercard-room-multi",
        scope: { kind: "room", id: "room_dev" },
        grants: [gSession],
        content: "Prefer compact bullet lists with bold lead-ins.",
      }),
    ).rejects.toThrow("usercard_private_only");

    const gWs = (await sendAndGrant("room_dev", "Use concise ISO dates in private drafts.", "s_builder")).grantId;
    await expect(
      call("memory_propose", {
        kind: "usercard",
        topic: "usercard-ws",
        scope: { kind: "workspace" },
        grants: [gWs],
        content: "Use concise ISO dates in private drafts.",
      }),
    ).rejects.toThrow("usercard_private_only");

    // 2) Adopt a personal session-scoped UserCard for s_builder AND seed a legacy workspace-scoped UserCard
    //    directly via Registry.propose to verify defense-in-depth recall/work/project/research/replay blocking!
    const sessionCard = await call("memory_propose", {
      kind: "usercard",
      topic: "usercard-private",
      scope: { kind: "session", id: "s_builder" },
      grants: [gSession],
      content: "Prefer compact bullet lists with bold lead-ins.",
    });
    await call("asset_decide", { ...pin(sessionCard), action: "adopt", reason: "Personal preference" });

    const wsCard = rt.store.command(rt.bus, (tx) =>
      reg().propose(tx, "memory", { grants: [gWs], topic: "usercard-ws", scope: { kind: "workspace" } }, "usercard", "Use concise ISO dates in private drafts."),
    );
    await call("asset_decide", { ...pin(reg().describe(wsCard)), action: "adopt", reason: "Legacy personal workspace preference" });

    // Allow control: private DM/session lookup for s_builder DOES return s_builder's UserCards!
    const privateRecall = await call("memory_search", { query: "", browse: true }, "s_builder");
    expect(privateRecall.entries.map((e: any) => e.version)).toContain(sessionCard.id);
    expect(privateRecall.entries.map((e: any) => e.version)).toContain(wsCard.id);

    // Deny #1: Multi-member room lookup (room_dev has builder + lead + reviewer) must NEVER leak UserCard!
    const roomRecall = await call("memory_search", { roomId: "room_dev", query: "", browse: true }, "s_builder");
    expect(roomRecall.entries.map((e: any) => e.version)).not.toContain(sessionCard.id);
    expect(roomRecall.entries.map((e: any) => e.version)).not.toContain(wsCard.id);

    // Deny #1b: Solo Work INSIDE a multi-member room (with `workId` set!) MUST ALSO block legacy workspace UserCard!
    const soloInMultiRoom = await call("work_start", {
      roomId: "room_dev",
      assignee: "s_builder",
      effect: "local",
      objective: "Solo task inside multi-member room",
      requiredItems: ["answer"],
      idempotencyKey: key(),
    });
    const soloStep = await call("work_get", { workId: soloInMultiRoom.workId }, "s_builder");
    const soloSupplied = (soloStep.steps[0].resources ?? []).map((r: any) => r.version);
    expect(soloSupplied).not.toContain(sessionCard.id);
    expect(soloSupplied).not.toContain(wsCard.id);

    // Deny #2: Other actor (s_lead) NEVER sees s_builder's UserCard anywhere (even with sessionInheritance)!
    const leadRecall = await call("memory_search", { query: "", browse: true }, "s_lead");
    expect(leadRecall.entries.map((e: any) => e.version)).not.toContain(sessionCard.id);
    expect(leadRecall.entries.map((e: any) => e.version)).not.toContain(wsCard.id);

    // Deny #3: Coordinator planning lookup NEVER leaks UserCard!
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision("room_dev"), roomId: "room_dev", sessionId: "s_builder", delegate: true, auto: true, accept: true });
    const planRecall = await call("memory_search", { roomId: "room_dev", query: "", browse: true, planning: true }, "s_builder");
    expect(planRecall.entries.map((e: any) => e.version)).not.toContain(sessionCard.id);
    expect(planRecall.entries.map((e: any) => e.version)).not.toContain(wsCard.id);

    // Deny #4: Multi-agent Work with downstream handoff (s_builder -> s_reviewer) NEVER supplies UserCard!
    const multiWork = await call("plan_set", {
      roomId: "room_dev",
      objective: "Draft brief for downstream reviewer handoff",
      autoDispatch: false,
      steps: [
        { id: "s1", title: "Draft", assignee: "@builder", effect: "local", produces: ["draft"] },
        {
          id: "s2",
          title: "Review",
          assignee: "@reviewer",
          effect: "local",
          inputs: [{ stepId: "s1", item: "draft" }],
          produces: ["signoff"],
        },
      ],
      idempotencyKey: key(),
    });
    await call("work_dispatch", {
      workId: multiWork.workId,
      expectedRevision: multiWork.revision,
      stepId: "s1",
      idempotencyKey: key(),
    });
    const builderStep = await call("work_get", { workId: multiWork.workId }, "s_builder");
    const multiSupplied = (builderStep.steps[0].resources ?? []).map((r: any) => r.version);
    expect(multiSupplied).not.toContain(sessionCard.id);
    expect(multiSupplied).not.toContain(wsCard.id);

    // Deny #5: Research `activeUserCards` for multi-member room AND shared project studies must NOT leak UserCard!
    const researchCards = (reg().curator.research as any).activeUserCards("s_builder", { kind: "room", id: "room_dev" });
    expect(researchCards.map((c: any) => c.topic)).not.toContain("usercard-private");
    expect(researchCards.map((c: any) => c.topic)).not.toContain("usercard-ws");

    // Deny #6: Project-scoped UserCard proposal is rejected, project search & project research block legacy UserCards,
    // and promoting a legacy project-scoped UserCard to workspace fails (`usercard_private_only`).
    const proj = await call("project_set", { title: "Alpha", sources: ["room_dev"] });
    const projMsg = await rt.bus.send({
      conversationId: "room_dev",
      target: { kind: "participant", id: "user" },
      source: "user",
      senderId: "user",
      text: "Keep bullet summaries under 5 lines.",
      idempotencyKey: key(),
    });
    const projRow = (await call("search", { roomId: "room_dev", query: "" })).matches.find(
      (m: any) => m.messageId === projMsg.message.id,
    );
    const projSel = { refs: [projRow.ref], recipient: "s_builder", source: "room_dev", projectId: proj.id, allowLearning: true, objective: "Proj UC" };
    const { preview: projPrev } = await call("context_preview", projSel);
    const gProj = (await call("context_grant", { selection: projSel, preview: projPrev, idempotencyKey: key() })).id as string;
    await expect(
      call("memory_propose", {
        kind: "usercard",
        topic: "usercard-proj",
        scope: { kind: "project", id: proj.id },
        grants: [gProj],
        content: "Keep bullet summaries under 5 lines.",
      }),
    ).rejects.toThrow("usercard_private_only");

    // Seed legacy project UserCard directly to verify defense-in-depth on project search, project study, and promote!
    const projCard = rt.store.command(rt.bus, (tx) =>
      reg().propose(tx, "memory", { grants: [gProj], topic: "usercard-proj", scope: { kind: "project", id: proj.id } }, "usercard", "Keep bullet summaries under 5 lines."),
    );
    await call("asset_decide", { ...pin(reg().describe(projCard)), action: "adopt", reason: "legacy temp" });

    const projSearch = await call("memory_search", { projectId: proj.id, query: "", browse: true }, "s_builder");
    expect(projSearch.entries.map((e: any) => e.version)).not.toContain(sessionCard.id);
    expect(projSearch.entries.map((e: any) => e.version)).not.toContain(wsCard.id);
    expect(projSearch.entries.map((e: any) => e.version)).not.toContain(projCard.id);

    const projResearchCards = (reg().curator.research as any).activeUserCards("s_builder", { kind: "project", id: proj.id });
    expect(projResearchCards).toEqual([]);

    const adoptedProjCard = reg().describe(reg().version(projCard.id)!);
    await expect(
      call("memory_promote", {
        pin: pin(adoptedProjCard),
        topic: "usercard-general",
        content: "Keep bullet summaries under 5 lines.",
        reason: "try promote",
        confirmGeneral: true,
      }),
    ).rejects.toThrow("usercard_private_only");
  });

  it("retrieval 4-state rerankStatus, per-doc Top-K dedup, softened tech terms, dual-layer code tokenization, Playbook excludes, and MLX worker batching", async () => {
    // 1) Explicit negative all-zero rerank drops rejected non-priority chunks instead of dumping 32 unranked hits!
    const noiseDocs = Array.from({ length: 32 }, (_, i) => ({
      key: `noise-${i}`,
      text: `Quarterly planning memo discussing general budget alignment item ${i}`,
      value: `noise-${i}`,
    }));
    const allZero = rankVisible(noiseDocs, "exact quarterly budget policy mismatch", {
      revision: "mlx-test",
      vectors: (_, rows) => rows.map(() => 0.4),
      rerank: (_, rows) => rows.map(() => 0),
    });
    expect(allZero.semantic?.rerankStatus).toBe("all_zero_abstain");
    expect(allZero.hits).toEqual([]);

    // 2) Distinguish applied / not_run / error_degraded cleanly
    const applied = rankVisible(noiseDocs.slice(0, 3), "general budget alignment review", {
      revision: "mlx-test",
      rerank: (_, rows) => rows.map((_, idx) => (idx === 0 ? 0.85 : 0)),
    });
    expect(applied.semantic?.rerankStatus).toBe("applied");
    expect(applied.hits.map((h) => h.key)).toEqual(["noise-0"]);

    const notRun = rankVisible(noiseDocs.slice(0, 2), "general budget alignment review", {
      revision: "mlx-test",
      vectors: (_, rows) => rows.map(() => 0.5),
    });
    expect(notRun.semantic?.rerankStatus).toBe("not_run");

    const errDeg = rankVisible(noiseDocs.slice(0, 2), "general budget alignment review", {
      revision: "mlx-test",
      vectors: (_, rows) => rows.map(() => 0.5),
      rerank: () => {
        throw new SemanticUnavailableError("rerank_timeout");
      },
    });
    expect(errDeg.semantic?.rerankStatus).toBe("error_degraded");
    expect(errDeg.semantic?.status).toBe("unavailable");

    // 3) Per-doc Top-K cap defeats single-document monopoly in rerank shortlist!
    const giantDoc = {
      key: "giant-doc",
      text: Array.from({ length: 40 }, (_, i) => `chunk ${i}: budget forecast variance metric ` + "x".repeat(450)).join("\n"),
      value: "giant-doc",
    };
    const siblingDocs = Array.from({ length: 6 }, (_, i) => ({
      key: `sib-${i}`,
      text: `sibling ${i}: budget forecast variance summary`,
      value: `sib-${i}`,
    }));
    let rerankSeenDocs = new Set<string>();
    rankVisible([giantDoc, ...siblingDocs], "budget forecast variance", {
      revision: "mlx-test",
      maxChars: 480,
      rerank: (_, rows) => {
        for (const r of rows) {
          const m = /^(?:\n)?(chunk \d+|sibling \d+)/.exec(r.trim());
          rerankSeenDocs.add(m ? (m[1]!.startsWith("chunk") ? "giant-doc" : m[1]!) : "other");
        }
        return rows.map(() => 0.5);
      },
    });
    expect(rerankSeenDocs.size).toBeGreaterThanOrEqual(6);

    // 4) Soften technical terms (`v2`, `k8s`, `30s`, `ci/cd`, `http2`, `es6`, `3d`, `b2b`) out of hard constraints while keeping real IDs exact!
    expect(constraints("migrate k8s http2 service to v2 with 30s timeout and ci/cd es6 3d b2b")).toEqual([]);
    expect(isNaturalLanguageQuery("migrate k8s service to v2 with 30s timeout")).toBe(true);
    expect(constraints("A17 ZX-213 src/lib/a.ts 2026-10-01").sort()).toEqual(["2026-10-01", "a17", "src/lib/a.ts", "zx-213"]);

    // 5) Dual-layer code tokenization splits camelCase / snake_case / kebab-case while preserving composite tokens!
    const codeDocs = [
      { key: "camel", text: "export function parseFlagMatrix(input: string) { return input; }", value: "camel" },
      { key: "snake", text: "def compute_tax_schedule(rows): return rows", value: "snake" },
      { key: "kebab", text: "configure rate-limit-burst for ingress", value: "kebab" },
    ];
    expect(rankVisible(codeDocs, "flag matrix").hits.map((h) => h.key)).toEqual(["camel"]);
    expect(rankVisible(codeDocs, "tax schedule").hits.map((h) => h.key)).toEqual(["snake"]);
    expect(rankVisible(codeDocs, "rate limit burst").hits.map((h) => h.key)).toEqual(["kebab"]);

    // 6) Playbook `excludes` is excluded from recall search just like Skill `excludes`!
    await enableLearning();
    const gPb = (await sendAndGrant("room_dev", "Billing workflow guidance for accounts.", "s_builder")).grantId;
    const pb = await call("individual_propose", {
      topic: "Billing guide",
      scope: { kind: "room", id: "room_dev" },
      grants: [gPb],
      method: {
        kind: "playbook",
        instructions: "Validate invoice subtotals.",
        applies: "billing invoices",
        excludes: "never apply to payroll_secret_token_xyz runs",
        rules: [{ id: "r1", principle: "Check subtotals", except: "Drafts", verify: "Sum matches", stop: "Missing row" }],
      },
    });
    await call("asset_decide", { ...pin(pb), action: "adopt", reason: "ok" });
    const pbHits = await call("individual_assets", { roomId: "room_dev", query: "payroll_secret_token_xyz" }, "s_builder");
    expect(pbHits.entries).toEqual([]);

    // 7) Python MLX worker: valid syntax, compatible version check (patch bump allowed), and batched `_embed`!
    const pyCheck = execFileSync(
      "python3",
      [
        "-B",
        "-c",
        `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("smlx", ${JSON.stringify(pyWorkerPath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
# Check compatible runtime check accepts patch upgrade without error
assert hasattr(mod, "_version_compatible"), "missing _version_compatible helper"
assert mod._version_compatible("mlx", "0.32.5") is True
assert mod._version_compatible("numpy", "2.6.1") is True
assert mod._version_compatible("numpy", "1.26.4") is False
assert hasattr(mod, "EMBED_BATCH_SIZE") and mod.EMBED_BATCH_SIZE >= 4
print(json.dumps({"ok": True, "batch": mod.EMBED_BATCH_SIZE}))
`,
      ],
      { encoding: "utf8" },
    );
    expect(JSON.parse(pyCheck.trim()).ok).toBe(true);
  });

  it("episodes real-time priority & snippet, decoupled ContextCompiler budgets, <=14 KiB pre-commit pagination, <=8 KiB inline artifacts, skill incomplete_original routing, and MCP annotations", async () => {
    await enableLearning();

    // 1) Episodes real-time priority + snippet: >200 historical rows must NEVER crowd out newest live native event!
    const nowMs = Date.now();
    const histJob = {
      source: "s_builder",
      generation: key(),
      epoch: 1,
      follow: true,
      state: "complete" as const,
      cursor: 210,
      length: 210,
      count: 0,
      gaps: 0,
      version: "v1",
      updatedAt: new Date(nowMs).toISOString(),
    };
    rt.store.tx.run((tx) => {
      rt.store.history.append(tx, histJob, {
        version: "v1",
        anchor: "a1",
        modifiedAt: nowMs,
        reset: false,
        cursor: 210,
        length: 210,
        progress: "complete",
        gaps: 0,
        observations: Array.from({ length: 210 }, (_, i) => ({
          sessionId: "s_builder",
          nativeEventId: `hist_${i}`,
          kind: "input" as const,
          nativeTime: new Date(nowMs - (300 - i) * 1000).toISOString(),
          text: `Old historical turn #${i} discussing archive logs`,
          sourceVersion: "v1",
        })),
      });
    });
    rt.bus.recordNativeRead("s_builder", "test-native", {
      source: "s_builder",
      version: "v1",
      cursor: 211,
      length: 211,
      progress: "complete",
      gaps: 0,
      observations: [
        {
          nativeEventId: "live_999",
          kind: "input",
          text: "Urgent live note containing LATEST_LIVE_MARKER_999 for immediate retrieval.",
          nativeTime: new Date(nowMs + 5000).toISOString(),
        },
      ],
    });
    const epRes = await call("work_episodes", { query: "LATEST_LIVE_MARKER_999" });
    expect(epRes.episodes.length).toBeGreaterThanOrEqual(1);
    const liveEp = epRes.episodes.find((e: any) => e.kind === "native_session" && e.sessionId === "s_builder");
    expect(liveEp).toBeTruthy();
    expect(liveEp.phases.some((p: any) => p.summary.includes("LATEST_LIVE_MARKER_999"))).toBe(true);
    expect(liveEp.snippet).toContain("LATEST_LIVE_MARKER_999");

    // 2) ContextCompiler decouples mandatory required budget from dynamic recalled budget!
    const mk = (override: Partial<Supply>): Supply => ({
      module: "memory",
      version: override.version ?? key(),
      hash: "h" + "0".repeat(64),
      kind: override.kind ?? "fact",
      topic: override.topic ?? "topic",
      content: override.content ?? "body",
      appliesTo: "room",
      readWith: "keelbay_read",
      refs: [],
      ...override,
    } as Supply);
    const bigRequired = mk({ version: "req-1", kind: "decision", topic: "mandatory", content: "R".repeat(3800) });
    const highRecall = Object.assign(
      mk({ version: "rec-1", kind: "fact", topic: "recalled", content: "High-value recalled fact " + "M".repeat(300) }),
      { [relevanceScore]: 0.95, [exactRecall]: true },
    );
    const compiled = ContextCompiler.compile(
      { actor: "s_builder", roomId: "room_dev", query: "recalled" },
      [bigRequired],
      new Map([["memory", () => [highRecall]]]),
    );
    expect(compiled.resources.map((r) => r.version)).toContain("req-1");
    expect(compiled.resources.map((r) => r.version)).toContain("rec-1");

    // 3) Daemon pre-commit <= 14 KiB wire budget on keelbay_work_evidence, keelbay_work_list, keelbay_unified_search!
    // Create 20 works with long objectives so unfiltered keelbay_work_list exceeds 20 KiB.
    for (let i = 0; i < 20; i++) {
      await call("work_start", {
        roomId: "room_dev",
        assignee: "s_builder",
        effect: "local",
        objective: `Bulk work #${i} ` + "objective-detail-segment-".repeat(45),
        requiredItems: ["out"],
        idempotencyKey: key(),
      });
    }
    const listPage1 = await call("work_list", { roomId: "room_dev", includeRoom: true }, "user");
    expect(Array.isArray(listPage1)).toBe(true);
    expect(listPage1.length).toBeGreaterThan(0);
    expect(listPage1.length).toBeLessThan(20);
    expect(Buffer.byteLength(JSON.stringify(listPage1), "utf8")).toBeLessThanOrEqual(14 * 1024);
    const listPage2 = await call("work_list", {
      roomId: "room_dev",
      includeRoom: true,
      beforeWorkId: listPage1.at(-1).workId,
    });
    expect(listPage2.length).toBeGreaterThan(0);
    expect(listPage2.map((x: any) => x.workId)).not.toContain(listPage1[0].workId);

    // Record 90 read receipts on a Coordinator-owned work so MCP agent (`s_lead`) calls `keelbay_work_evidence`!
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision("room_dev"), roomId: "room_dev", sessionId: "s_lead", delegate: true, auto: true, accept: true });
    const coordWork = await call(
      "work_start",
      {
        roomId: "room_dev",
        assignee: "s_builder",
        effect: "local",
        objective: "Coordinator evidence budget test",
        requiredItems: ["out"],
        idempotencyKey: key(),
      },
      "s_lead",
    );
    const bwView = await call("work_get", { workId: coordWork.workId }, "s_builder");
    const bwAttId = bwView.steps[0].attempt.id;
    const fakeReads = Array.from({ length: 90 }, (_, i) => ({
      via: "work_open" as const,
      workId: coordWork.workId,
      attemptId: bwAttId,
      ref: `input:big_document_reference_payload_section_${i}_with_long_name_for_budget_test`,
      hash: "h" + String(i).padStart(64, "0"),
      start: i * 100,
      end: (i + 1) * 100,
      total: 9000,
    }));
    rt.modules.recordReads("s_builder", fakeReads);
    // Agent caller gets pre-commit <= 14 KiB paginated response with zero skipped reads.
    const evPage1 = await call("work_evidence", { workId: coordWork.workId }, "s_lead");
    expect(Buffer.byteLength(JSON.stringify(evPage1), "utf8")).toBeLessThanOrEqual(14 * 1024);
    expect(evPage1.nextAfter).not.toBeNull();
    // MCP serializer ALSO safely trims oversized `reads` payloads instead of collapsing to the 3-key notice stub!
    const ownerFullEv = await call("work_evidence", { workId: coordWork.workId }, "user");
    const mcpEv = JSON.parse(serializeWithMcpBudget("keelbay_work_evidence", ownerFullEv));
    expect(Array.isArray(mcpEv.reads)).toBe(true);
    expect(Array.isArray(mcpEv.attempts)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(mcpEv), "utf8")).toBeLessThanOrEqual(16 * 1024);
    // Walk remaining agent pages with `nextAfter` — total reads must cover all 90 without gaps!
    const collectedSeqs = new Set<number>(evPage1.reads.map((r: any) => r.seq));
    let cursor = evPage1.nextAfter;
    let guard = 0;
    while (cursor !== null && guard++ < 10) {
      const nextPage = await call("work_evidence", { workId: coordWork.workId, after: cursor }, "s_lead");
      expect(Buffer.byteLength(JSON.stringify(nextPage), "utf8")).toBeLessThanOrEqual(14 * 1024);
      for (const r of nextPage.reads) collectedSeqs.add(r.seq);
      cursor = nextPage.nextAfter;
    }
    expect(collectedSeqs.size).toBeGreaterThanOrEqual(90);

    // `keelbay_unified_search` stays <= 14 KiB even with many verbose matches across groups
    for (let i = 0; i < 12; i++) {
      await rt.bus.send({
        conversationId: "room_dev",
        target: { kind: "participant", id: "user" },
        source: "user",
        senderId: "user",
        text: `UNIFIED_BUDGET_PROBE #${i} ` + "verbose-message-padding-".repeat(80),
        idempotencyKey: key(),
      });
    }
    const unified = await call("unified_search", { roomId: "room_dev", query: "UNIFIED_BUDGET_PROBE", limit: 12 });
    expect(Buffer.byteLength(JSON.stringify(unified), "utf8")).toBeLessThanOrEqual(14 * 1024);
    expect(unified.groups).toBeTruthy();
    expect(unified.coverage).toBeTruthy();

    // 4) `host.ts:209` routes Skill `incomplete_original` to `keelbay_read` / `keelbay_individual_assets` (NOT `keelbay_memory_search`)!
    const gSk = (await sendAndGrant("room_dev", "Long skill source for routing verification.", "s_builder")).grantId;
    const bigSkill = await call("individual_propose", {
      topic: "Large audit skill",
      scope: { kind: "room", id: "room_dev" },
      grants: [gSk],
      method: {
        kind: "skill",
        instructions: "Audit protocol " + "detail-step-".repeat(260),
        applies: "audit protocol routing",
        excludes: "unrelated tasks",
        rules: [{ id: "r1", principle: "Verify every line", except: "None", verify: "Hash check", stop: "Mismatch" }],
        references: [{ title: "Checklist", body: "Detailed verification checklist " + "line-".repeat(200) }],
      },
    });
    await call("asset_decide", { ...pin(bigSkill), action: "adopt", reason: "ok" });
    const skWork = await call("work_start", {
      roomId: "room_dev",
      assignee: "s_builder",
      effect: "local",
      objective: "Run audit protocol routing check",
      requiredItems: ["out"],
      idempotencyKey: key(),
    });
    const skView = await call("work_get", { workId: skWork.workId }, "s_builder");
    const skAtt = skView.steps[0].attempt.id;
    let errMsg = "";
    try {
      await call(
        "work_submit",
        {
          workId: skWork.workId,
          attemptId: skAtt,
          usedResources: [bigSkill.id],
          items: [{ name: "out", text: "Submitted without reading full skill" }],
          idempotencyKey: key(),
        },
        "s_builder",
      );
    } catch (e: any) {
      errMsg = e?.message ?? String(e);
    }
    expect(errMsg).toContain("incomplete_original");
    expect(errMsg).toContain("keelbay_read");
    expect(errMsg).not.toContain("keelbay_memory_search");

    // 5) Tightened `INLINE_ARTIFACT_BYTES <= 8 KiB` AND accurate MCP `annotations` (`openWorldHint: false`, mutating `idempotentHint: false`)
    const prevKeelbayHome = process.env.KEELBAY_HOME;
    const prevHome = process.env.HOME;
    const srvHome = mkdtempSync(join(tmpdir(), "keelbay-d2-srv-"));
    const srvWorkdir = mkdtempSync(join(tmpdir(), "keelbay-d2-wd-"));
    process.env.HOME = srvHome;
    process.env.KEELBAY_HOME = join(srvHome, ".keelbay");
    const srv = await startServer(0, { seedDemo: true, intelligenceDisabled: true, autoIntelligence: false });
    try {
      // Ensure s_builder has a real isolated workdir outside daemon home for materialization check.
      srv.runtime.bus.sessions.get("s_builder")!.workdir = srvWorkdir;
      const baseUrl = `http://127.0.0.1:${srv.port}`;
      const mcpClientApi = new KeelbayClient(baseUrl, { sessionId: "s_builder", home: join(srvHome, ".keelbay") });
      const smallBuf = Buffer.from("small-artifact-1kb-" + "a".repeat(500));
      const largeBuf = Buffer.from("large-artifact-16kb-" + "b".repeat(16 * 1024));
      const putSmall = await mcpClientApi.artifactPut({
        name: "small.txt",
        contentBase64: smallBuf.toString("base64"),
        conversationId: "room_dev",
      });
      const putLarge = await mcpClientApi.artifactPut({
        name: "large.txt",
        contentBase64: largeBuf.toString("base64"),
        conversationId: "room_dev",
      });
      const gotSmall = await mcpClientApi.artifactGet({ artifactId: putSmall.artifactId });
      expect(gotSmall.contentBase64).toBeTruthy();

      const gotLarge = await mcpClientApi.artifactGet({ artifactId: putLarge.artifactId });
      // 16 KiB artifact MUST materialize to disk path instead of returning inline base64!
      expect(gotLarge.path).toBeTruthy();
      expect(gotLarge.contentBase64).toBeUndefined();

      // Verify MCP tool annotations over in-memory transport against real daemon catalog!
      const catalog = await mcpClientApi.catalog();
      const mcpServer = createKeelbayServer(mcpClientApi, catalog);
      const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
      await mcpServer.connect(sTrans);
      const client = new Client({ name: "d2-test", version: "1.0.0" });
      await client.connect(cTrans);
      const { tools } = await client.listTools();
      for (const tool of tools) {
        expect(tool.annotations?.openWorldHint, `${tool.name} openWorldHint`).toBe(false);
        if (tool.annotations?.readOnlyHint === false && tool.name !== "keelbay_status") {
          expect(tool.annotations?.idempotentHint, `${tool.name} idempotentHint`).not.toBe(true);
        }
      }
      await client.close();
      await mcpServer.close();
    } finally {
      await new Promise<void>((res) => srv.server.close(() => res()));
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevKeelbayHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevKeelbayHome;
      rmSync(srvHome, { recursive: true, force: true });
      rmSync(srvWorkdir, { recursive: true, force: true });
    }
  });
});
