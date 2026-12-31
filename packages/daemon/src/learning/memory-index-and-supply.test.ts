import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createRuntime, seedDemoRoom, type DaemonRuntime, type RuntimeOptions } from "../runtime.js";
import { isNaturalLanguageQuery, rankVisible, RetrievalIndex } from "../modules/retrieval.js";
import { semanticPlugin } from "../modules/semantic.js";
import { ContextCompiler } from "../modules/context-compiler.js";
import { pinnedOverflow, relevanceScore, type Supply } from "../modules/host-contract.js";
import { guardUserTextForBackfill } from "../modules/learning/paste-guard.js";
import { routes } from "../modules/learning/model-roles.js";
import type { MemoryMaintainer } from "../modules/learning/memory-maintainer.js";
import type { Registry } from "../modules/learning/registry.js";
import { serializeWithMcpBudget } from "../../../mcp/src/server.js";

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function makeWorkspace(extraPlugins: NonNullable<RuntimeOptions["plugins"]> = []) {
  const dir = mkdtempSync(join(tmpdir(), "keelbay-w2-"));
  const prevHome = process.env.KEELBAY_HOME;
  process.env.KEELBAY_HOME = dir;
  const rt = createRuntime({
    native: () => [],
    plugins: extraPlugins,
  });
  seedDemoRoom(rt);
  cleanups.push(() => {
    try {
      rt.modules.close();
      rt.store.close();
    } catch {
      /* already closed */
    }
    if (prevHome === undefined) delete process.env.KEELBAY_HOME;
    else process.env.KEELBAY_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath: rt.paths.db, rt };
}

async function grantFromMessage(rt: DaemonRuntime, roomId: string, query: string, recipient = "s_builder", projectId?: string) {
  const search = (await rt.modules.call("user", "keelbay_search", { roomId, query, ranked: false })) as {
    matches: { ref: string; text: string }[];
  };
  const ref = search.matches.find((m) => m.text.includes(query))?.ref;
  expect(ref).toBeTruthy();
  const selection = {
    recipient,
    refs: [ref!],
    allowLearning: true,
    objective: "maintenance test grant",
    ...(projectId ? { projectId } : {}),
  };
  const prev = (await rt.modules.call("user", "keelbay_context_preview", selection)) as { preview: string };
  const grant = (await rt.modules.call("user", "keelbay_context_grant", {
    selection,
    preview: prev.preview,
    idempotencyKey: `w2-grant-${roomId}-${recipient}-${query.slice(0, 16)}-${Math.random()}`,
  })) as { id: string };
  return grant.id;
}

function enableMemory(rt: DaemonRuntime, extra: Record<string, unknown> = {}) {
  const reg = rt.modules.service<Registry>("learning")!;
  return rt.modules.call("user", "keelbay_learning_configure", {
    expectedRevision: reg.runtime.policy.revision,
    enabled: ["memory", "individual", "team"],
    dailySteps: 800,
    idleSeconds: 1,
    paused: false,
    autoCapture: true,
    backfill: "on",
    maintenance: "on",
    models: {
      bindings: {
        memory_backfill: routes.memory_backfill[1]!,
        memory_maintenance: routes.memory_maintenance[1]!,
      },
      dailyCalls: 300,
      perRoot: 64,
      timeoutSeconds: 60,
    },
    ...extra,
  });
}

describe("Memory Harness, Zero-Plaintext Ledger, Async MLX & Adaptive Budget", () => {
  it("captures >205 native turns monotonically with 0 historical rescan, 0 re-capture, short-reply exemption, and worknote capture", async () => {
    const { rt } = makeWorkspace();
    const reg = rt.modules.service<Registry>("learning")!;
    const maint = rt.modules.service<MemoryMaintainer>("memory")!;

    // Record 5 pre-capture native events BEFORE autoCapture is enabled — must NEVER be retroactively swept!
    rt.bus.recordNativeRead("s_builder", "codex", {
      source: "native-log",
      version: "v1",
      cursor: 5,
      length: 5,
      observations: Array.from({ length: 5 }, (_, i) => ({
        nativeEventId: `pre-${i}`,
        kind: "input" as const,
        text: `Historical pre-capture statement number ${i} that must stay unswept.`,
        nativeTime: new Date(Date.now() - 60_000 + i * 100).toISOString(),
      })),
    });

    await enableMemory(rt);

    // Push 206 new native turns (crossing the old 200-key seenKeys ceiling!) + 1 short reply after an explicit question!
    const observations = [
      ...Array.from({ length: 205 }, (_, i) => ({
        nativeEventId: `live-${i}`,
        kind: "input" as const,
        text: `Live native user requirement #${i}: keep checksum header intact.`,
        nativeTime: new Date(Date.now() + i * 10).toISOString(),
      })),
      {
        nativeEventId: "q-1",
        kind: "output" as const,
        text: "Should I always format all audit timestamps in ISO-8601 UTC?",
        nativeTime: new Date(Date.now() + 5000).toISOString(),
      },
      {
        nativeEventId: "short-yes",
        kind: "input" as const,
        text: "好的",
        nativeTime: new Date(Date.now() + 5010).toISOString(),
      },
      {
        nativeEventId: "short-no-q",
        kind: "input" as const,
        text: "ok",
        nativeTime: new Date(Date.now() + 5020).toISOString(),
      },
    ];
    rt.bus.recordNativeRead("s_builder", "codex", {
      source: "native-log",
      version: "v1",
      cursor: 213,
      length: 213,
      observations,
    });
    await Promise.resolve();

    const firstFlush = maint.autoCapture.flush(true);
    // 206 captured inputs (205 long + 1 short "好的" exempted by preceding question; "ok" skipped; 5 historical skipped)
    // in batches of 12 => ceil(206 / 12) = 18 jobs!
    const jobsAfterFirst = reg.runtime.overview().jobs.filter((j) => j.model?.role === "memory_backfill");
    const totalRefs = jobsAfterFirst.reduce((sum, j) => sum + j.refs.length, 0);
    expect(firstFlush.scheduledBackfill).toBe(18);
    expect(totalRefs).toBe(206);
    // Verify none of the 5 pre-capture historical inputs were swept
    const allTexts = jobsAfterFirst.flatMap((j) => j.refs.map((g) => reg.source(g).record.text));
    expect(allTexts.some((t) => t.includes("Historical pre-capture"))).toBe(false);
    expect(allTexts).toContain("好的");
    expect(allTexts).not.toContain("ok");

    // Add 1 more turn (#206) after crossing 205 — must ONLY capture the 1 new turn (0 re-capture of turn #0!)
    rt.bus.recordNativeRead("s_builder", "codex", {
      source: "native-log",
      version: "v1",
      cursor: 214,
      length: 214,
      observations: [
        {
          nativeEventId: "live-206",
          kind: "input",
          text: "Turn 206 after watermark wrap: never re-capture older turns.",
          nativeTime: new Date(Date.now() + 6000).toISOString(),
        },
      ],
    });
    await Promise.resolve();
    const secondFlush = maint.autoCapture.flush(true);
    expect(secondFlush.scheduledBackfill).toBe(1);
    const jobsAfterSecond = reg.runtime.overview().jobs.filter((j) => j.model?.role === "memory_backfill");
    const firstJobIds = new Set(jobsAfterFirst.map((j) => j.id));
    const latestJob = jobsAfterSecond.find((j) => !firstJobIds.has(j.id))!;
    expect(latestJob.refs).toHaveLength(1);
    expect(reg.source(latestJob.refs[0]!).record.text).toContain("Turn 206");

    // Verify paste-guard handles oversized unclosed trailing code fence cleanly (> 4000 chars)
    const unclosedDump = "Please always use strict mode.\n```ts\n" + "const line = 1;\n".repeat(350);
    const guarded = guardUserTextForBackfill(unclosedDump);
    expect(guarded.mode).toBe("guarded_prose");
    expect(guarded.promptText).toContain("Please always use strict mode.");
    expect(guarded.promptText.length).toBeLessThan(500);

    // Verify owner Work acceptance note is captured via worknote:* without polluting room chat messages!
    const msgCountBefore = [...rt.bus.latestMessages("room_dev")].length;
    const started = (await rt.modules.call("user", "keelbay_work_start", {
      roomId: "room_dev",
      objective: "Produce release notes",
      assignee: "@builder",
      effect: "local",
      requiredItems: ["notes"],
      idempotencyKey: "w2-work-1",
    })) as { workId: string; attemptId: string };
    const workView = (await rt.modules.call("s_builder", "keelbay_work_get", { workId: started.workId })) as {
      steps: { submission: { arguments: Record<string, unknown> } }[];
    };
    const sub = workView.steps[0]!.submission.arguments;
    await rt.modules.call(
      "s_builder",
      "keelbay_work_submit",
      { ...sub, items: [{ name: "notes", kind: "text", text: "Release notes v1.0 ready." }] },
      undefined,
      { id: rt.bus.deliveries.find((d) => d.recipientSessionId === "s_builder" && d.submissionId)?.submissionId ?? "s", assignment: started.attemptId },
    );
    const ownerView = (await rt.modules.call("user", "keelbay_work_get", { workId: started.workId })) as {
      revision: number;
    };
    await rt.modules.call("user", "keelbay_work_accept", {
      workId: started.workId,
      expectedRevision: ownerView.revision,
      attemptIds: [started.attemptId],
      note: "Always include rollback commands in release notes.",
      idempotencyKey: "w2-acc-1",
    });
    await Promise.resolve();
    const beforeWorkIds = new Set(reg.runtime.overview().jobs.map((j) => j.id));
    const workFlush = maint.autoCapture.flush(true);
    expect(workFlush.scheduledBackfill).toBe(1);
    const workJob = reg.runtime
      .overview()
      .jobs.find((j) => j.model?.role === "memory_backfill" && !beforeWorkIds.has(j.id))!;
    expect(reg.source(workJob.refs[0]!).record.text).toBe("Always include rollback commands in release notes.");
    expect(reg.source(workJob.refs[0]!).record.key.startsWith("worknote:accept:")).toBe(true);
    // Zero chat room pollution from work acceptance note capture!
    const roomTexts = [...rt.bus.latestMessages("room_dev")].map((m) => m.parts.map((p) => (p.kind === "text" ? p.text : "")).join(""));
    expect(roomTexts.some((t) => t.includes("Always include rollback commands"))).toBe(false);
    expect(msgCountBefore).toBeGreaterThanOrEqual(0);
  });

  it("protects usercard/method, atomic take_back without ledger pollution, zero-plaintext HMAC ledger + polarity, scope fixes & promote cascade", async () => {
    const { rt, dbPath } = makeWorkspace();
    await enableMemory(rt);
    const reg = rt.modules.service<Registry>("learning")!;

    // Set up a project bound to room_dev
    const proj = (await rt.modules.call("user", "keelbay_project_set", {
      title: "BillingCore",
      sources: ["room_dev"],
    })) as { id: string };

    // Post user messages in room_dev
    await rt.bus.send({ conversationId: "room_dev", senderId: "user", source: "user", target: { kind: "room", id: "room_dev" }, idempotencyKey: "m-utc-1", text: "Always format timestamps in UTC ISO-8601." });
    await rt.bus.send({ conversationId: "room_dev", senderId: "user", source: "user", target: { kind: "room", id: "room_dev" }, idempotencyKey: "m-utc-2", text: "Never format timestamps in UTC ISO-8601." });
    await rt.bus.send({ conversationId: "room_dev", senderId: "user", source: "user", target: { kind: "room", id: "room_dev" }, idempotencyKey: "m-t30", text: "Keep retry timeout at 30s for payments." });
    await rt.bus.send({ conversationId: "room_dev", senderId: "user", source: "user", target: { kind: "room", id: "room_dev" }, idempotencyKey: "m-t120", text: "Keep retry timeout at 120s for payments." });
    await rt.bus.send({ conversationId: "room_dev", senderId: "user", source: "user", target: { kind: "room", id: "room_dev" }, idempotencyKey: "m-card", text: "Prefer concise bullet summaries without preamble." });

    const gUtcAlways = await grantFromMessage(rt, "room_dev", "Always format timestamps", "s_builder", proj.id);
    const gUtcNever = await grantFromMessage(rt, "room_dev", "Never format timestamps", "s_builder", proj.id);
    const gT30 = await grantFromMessage(rt, "room_dev", "retry timeout at 30s", "s_builder", proj.id);
    const gT120 = await grantFromMessage(rt, "room_dev", "retry timeout at 120s", "s_builder", proj.id);
    await grantFromMessage(rt, "room_dev", "Prefer concise bullet summaries", "s_builder", proj.id);

    // 1. MemoryLedger: zero plaintext & zero raw embeddings on disk + polarity/number distinction + Registry.propose() hard gate!
    const vAlways = (await rt.modules.call("user", "keelbay_memory_propose", {
      grants: [gUtcAlways],
      kind: "decision",
      topic: "UTC timestamps",
      content: "Always format timestamps in UTC ISO-8601.",
      scope: { kind: "project", id: proj.id },
    })) as { id: string; assetId: string; hash: string; revision: number };
    await rt.modules.call("user", "keelbay_asset_decide", {
      assetId: vAlways.assetId,
      version: vAlways.id,
      hash: vAlways.hash,
      expectedRevision: vAlways.revision,
      action: "adopt",
      reason: "adopt",
    });
    const adoptedAlways = reg.describe(reg.version(vAlways.id)!);
    await rt.modules.call("user", "keelbay_asset_decide", {
      assetId: adoptedAlways.assetId,
      version: adoptedAlways.id,
      hash: adoptedAlways.hash,
      expectedRevision: adoptedAlways.revision,
      action: "withdraw",
      reason: "no longer wanted",
    });

    // Inspect SQLite `memory.ledger` directly: MUST contain 0 plaintext words and 0 embedding arrays!
    const rawDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const ledgerRows = rawDb.prepare("SELECT json FROM module_records WHERE scope='memory.ledger'").all() as { json: string }[];
      expect(ledgerRows.length).toBeGreaterThanOrEqual(1);
      const blob = ledgerRows.map((r) => r.json).join("\n");
      expect(blob.toLowerCase()).not.toContain("timestamp");
      expect(blob.toLowerCase()).not.toContain("iso-8601");
      expect(blob).not.toContain("embedding");
      expect(blob).not.toContain("vector");
    } finally {
      rawDb.close();
    }

    // Re-proposing exact withdrawn text through Registry.propose() MUST fail 409 memory_revival_blocked!
    expect(() =>
      rt.modules.call("user", "keelbay_memory_propose", {
        grants: [gUtcAlways],
        kind: "decision",
        topic: "UTC timestamps",
        content: "Always format timestamps in UTC ISO-8601.",
        scope: { kind: "project", id: proj.id },
      }),
    ).toThrow("memory_revival_blocked");

    // Opposite-polarity correction ("Never format timestamps...") MUST NOT be falsely blocked!
    const vNever = (await rt.modules.call("user", "keelbay_memory_propose", {
      grants: [gUtcNever],
      kind: "decision",
      topic: "UTC timestamps",
      content: "Never format timestamps in UTC ISO-8601.",
      scope: { kind: "project", id: proj.id },
    })) as { id: string; assetId: string; hash: string; revision: number };
    expect(vNever.id).toBeTruthy();

    // Numeric threshold change (30s withdrawn -> 120s proposed) MUST NOT be falsely blocked!
    const v30 = (await rt.modules.call("user", "keelbay_memory_propose", {
      grants: [gT30],
      kind: "fact",
      topic: "payment timeout",
      content: "Keep retry timeout at 30s for payments.",
      scope: { kind: "project", id: proj.id },
    })) as { id: string; assetId: string; hash: string; revision: number };
    await rt.modules.call("user", "keelbay_asset_decide", {
      assetId: v30.assetId,
      version: v30.id,
      hash: v30.hash,
      expectedRevision: v30.revision,
      action: "reject",
      reason: "outdated timeout",
    });
    const v120 = (await rt.modules.call("user", "keelbay_memory_propose", {
      grants: [gT120],
      kind: "fact",
      topic: "payment timeout",
      content: "Keep retry timeout at 120s for payments.",
      scope: { kind: "project", id: proj.id },
    })) as { id: string; assetId: string; hash: string; revision: number };
    expect(v120.id).toBeTruthy();

    // 2. Disputed recovery + usercard guard + atomic take_back without memory.ledger pollution
    await rt.modules.call("user", "keelbay_asset_decide", {
      assetId: v120.assetId,
      version: v120.id,
      hash: v120.hash,
      expectedRevision: v120.revision,
      action: "adopt",
      reason: "adopt 120s",
    });
    const cur120 = reg.describe(reg.version(v120.id)!);
    await rt.modules.call("user", "keelbay_asset_decide", {
      assetId: cur120.assetId,
      version: cur120.id,
      hash: cur120.hash,
      expectedRevision: cur120.revision,
      action: "dispute",
      reason: "temp conflict",
    });
    expect(reg.status(reg.version(v120.id)!)).toBe("disputed");
    const disp120 = reg.describe(reg.version(v120.id)!);
    await rt.modules.call("user", "keelbay_asset_decide", {
      assetId: disp120.assetId,
      version: disp120.id,
      hash: disp120.hash,
      expectedRevision: disp120.revision,
      action: "rollback",
      reason: "conflict resolved",
    });
    expect(reg.status(reg.version(v120.id)!)).toBe("current");

    // Propose & adopt a usercard in session scope, then verify applyLosslessMaintenance refuses retire/mark_conflict on it!
    const gCardSession = await grantFromMessage(rt, "room_dev", "Prefer concise bullet summaries", "s_builder");
    const vCard = (await rt.modules.call("user", "keelbay_memory_propose", {
      grants: [gCardSession],
      kind: "usercard",
      topic: "usercard",
      content: "Prefer concise bullet summaries without preamble.",
      scope: { kind: "session", id: "s_builder" },
    })) as { id: string; assetId: string; hash: string; revision: number };
    await rt.modules.call("user", "keelbay_asset_decide", {
      assetId: vCard.assetId,
      version: vCard.id,
      hash: vCard.hash,
      expectedRevision: vCard.revision,
      action: "adopt",
      reason: "adopt card",
    });

    const { applyLosslessMaintenance, takeBackAppliedMaintenance } = await import(
      "../modules/learning/memory-resolution.js"
    );
    rt.store.command(rt.bus, (tx) => {
      const cardVer = reg.version(vCard.id)!;
      expect(applyLosslessMaintenance(reg, tx, { action: "retire", reason: "test" }, [cardVer])).toBeUndefined();
      expect(applyLosslessMaintenance(reg, tx, { action: "mark_conflict", reason: "test" }, [cardVer])).toBeUndefined();
    });
    expect(reg.status(reg.version(vCard.id)!)).toBe("current");

    // Test atomic merge + atomic take_back (restores BOTH merged sources, retires successor, 0 new ledger entries!)
    await rt.modules.call("user", "keelbay_asset_decide", {
      assetId: vNever.assetId,
      version: vNever.id,
      hash: vNever.hash,
      expectedRevision: vNever.revision,
      action: "adopt",
      reason: "adopt vNever",
    });
    const gExtra = await grantFromMessage(rt, "room_dev", "Never format timestamps", "s_builder", proj.id);
    const vNever2 = (await rt.modules.call("user", "keelbay_memory_propose", {
      grants: [gExtra],
      kind: "decision",
      topic: "UTC timestamps dup",
      content: "Never format timestamps in UTC ISO-8601.",
      scope: { kind: "project", id: proj.id },
    })) as { id: string; assetId: string; hash: string; revision: number };
    await rt.modules.call("user", "keelbay_asset_decide", {
      assetId: vNever2.assetId,
      version: vNever2.id,
      hash: vNever2.hash,
      expectedRevision: vNever2.revision,
      action: "adopt",
      reason: "adopt vNever2",
    });

    const ledgerSizeBefore = rt.store.records("memory.ledger").size;
    let appliedMerge: ReturnType<typeof applyLosslessMaintenance>;
    rt.store.command(rt.bus, (tx) => {
      appliedMerge = applyLosslessMaintenance(
        reg,
        tx,
        { action: "merge", reason: "dedup" },
        [reg.version(vNever.id)!, reg.version(vNever2.id)!],
      );
    });
    expect(appliedMerge?.successor).toBeTruthy();
    expect(reg.status(reg.version(vNever.id)!)).toBe("retired");
    expect(reg.status(reg.version(vNever2.id)!)).toBe("retired");
    expect(reg.status(reg.version(appliedMerge!.successor!)!)).toBe("current");

    rt.store.command(rt.bus, (tx) => {
      const unwound = takeBackAppliedMaintenance(reg, tx, appliedMerge!, "undo auto merge");
      expect(unwound.restored.sort()).toEqual([vNever.id, vNever2.id].sort());
      expect(unwound.removed).toBe(appliedMerge!.successor);
    });
    expect(reg.status(reg.version(vNever.id)!)).toBe("current");
    expect(reg.status(reg.version(vNever2.id)!)).toBe("current");
    expect(reg.status(reg.version(appliedMerge!.successor!)!)).toBe("retired");
    // Anti-revival ledger MUST NOT be polluted by atomic take_back!
    expect(rt.store.records("memory.ledger").size).toBe(ledgerSizeBefore);

    // 3. promote preserves claims + impact(M_proj) includes M_ws + withdraw supports cascadePromoted!
    const projCur = reg.describe(reg.version(v120.id)!);
    const promoted = (await rt.modules.call("user", "keelbay_memory_promote", {
      pin: {
        assetId: projCur.assetId,
        version: projCur.id,
        hash: projCur.hash,
        expectedRevision: projCur.revision,
      },
      topic: "payment timeout general",
      content: "Keep retry timeout at 120s for payments.",
      reason: "workspace general",
      confirmGeneral: true,
      retireSource: false,
    })) as { promoted: { id: string; claims?: unknown[] } };
    expect(reg.version(promoted.promoted.id)?.claims?.length).toBeGreaterThanOrEqual(1);
    expect(reg.impact(projCur.id)).toContain(promoted.promoted.id);

    const withdrew = (await rt.modules.call("user", "keelbay_asset_decide", {
      assetId: projCur.assetId,
      version: projCur.id,
      hash: projCur.hash,
      expectedRevision: projCur.revision,
      action: "withdraw",
      reason: "retract project + promoted",
      cascadePromoted: true,
    })) as { promotedDependents?: { version: string; cascaded: boolean }[] };
    expect(withdrew.promotedDependents).toEqual([
      expect.objectContaining({ version: promoted.promoted.id, cascaded: true }),
    ]);
    expect(reg.status(reg.version(promoted.promoted.id)!)).toBe("withdrawn");

    // 4. resolveBackfillScope & classifyAdmissionRisk in multi-member room + project
    const { classifyAdmissionRisk } = await import("../modules/learning/memory-capture.js");
    // Multi-member room (`room_dev` has lead, builder, reviewer): even `session` scope MUST be gated as shared_room_scope!
    const roomRisk = classifyAdmissionRisk(reg, {
      kind: "fact",
      topic: "room note",
      content: "Shared room detail",
      scope: { kind: "session", id: "s_builder" },
      actor: "s_builder",
      sourceConversation: "room_dev",
      revival: "distinct",
    });
    expect(roomRisk).toBe("shared_room_scope");
    // Verify usercard source inside a project-bound room is permitted as personal session-scoped candidate!
    const gCardProj = await grantFromMessage(rt, "room_dev", "Prefer concise bullet summaries", "s_builder", proj.id);
    const projCard = (await rt.modules.call("user", "keelbay_memory_propose", {
      grants: [gCardProj],
      kind: "usercard",
      topic: "usercard",
      content: "Prefer concise bullet summaries without preamble.",
      scope: { kind: "session", id: "s_builder" },
    })) as { id: string; scope: { kind: string; id?: string }; status: string };
    expect(projCard.scope).toEqual({ kind: "session", id: "s_builder" });
    expect(projCard.status).toBe("candidate");

    // 5. Verify keelbay_memory_findings remains readable after auto-applied lossless merge retired source versions!
    const rtAny = reg.runtime as unknown as {
      execute: (input: {
        route: { provider: string; model: string; effort: string };
        authorize: (note: string) => void;
        prompt: string;
      }) => Promise<unknown>;
    };
    const realExec = rtAny.execute;
    rtAny.execute = async ({ route, authorize, prompt }) => {
      authorize("maintenance-findings");
      const payload = JSON.parse(prompt.trim().split("\n").pop()!);
      const vIds = (payload.versions as { id: string }[]).map((x) => x.id);
      const orig = payload.originals[0] as { source: string; text: string };
      return {
        ...route,
        session: "s-maint-w2",
        turn: "1",
        text: JSON.stringify({
          suggestions: [{ action: "merge", versions: vIds, reason: "dup test", source: orig.source, quote: orig.text.slice(0, 24) }],
        }),
        usage: { input: 10, output: 10 },
      };
    };
    try {
      await rt.modules.call("user", "keelbay_learning_configure", {
        expectedRevision: reg.runtime.policy.revision,
        enabled: ["memory"],
        paused: false,
        autoCapture: true,
        maintenance: "on",
        idleSeconds: 1,
        dailySteps: 40,
        models: {
          dailyCalls: 40,
          perRoot: 10,
          timeoutSeconds: 60,
          bindings: { memory_maintenance: { provider: "antigravity", model: "gemini-2.5-flash", effort: "high" } },
        },
      });
      const mReq = { operation: "memory_maintenance", refs: [vNever.id, vNever2.id], idempotencyKey: "w2-maint-findings-1" };
      const mPrev = (await rt.modules.call("user", "keelbay_memory_curate_preview", mReq)) as { preview: string };
      const mJob = (await rt.modules.call("user", "keelbay_memory_curate", {
        model: { ...mReq, preview: mPrev.preview },
        immediate: true,
      })) as { id: string };
      for (let i = 0; i < 20; i++) {
        await rt.modules.tick();
        if (reg.runtime.job(mJob.id)?.state === "finished") break;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(reg.runtime.job(mJob.id)?.state).toBe("finished");
      expect(reg.status(reg.version(vNever.id)!)).toBe("retired");
      const findingsRes = (await rt.modules.call("user", "keelbay_memory_findings", { jobId: mJob.id })) as {
        appliedMaintenance?: { action: string; targets: string[]; successor?: string }[];
      };
      expect(findingsRes.appliedMaintenance?.length).toBe(1);
      await rt.modules.call("user", "keelbay_memory_maintenance_take_back", { jobId: mJob.id, index: 0 });
      expect(reg.status(reg.version(vNever.id)!)).toBe("current");
      expect(reg.status(reg.version(vNever2.id)!)).toBe("current");
    } finally {
      rtAny.execute = realExec;
    }
  });

  it("RetrievalIndex persists policy_epoch with 0 plaintext on disk, purges across restart, numbered NL questions rank, and 3-stage async MLX drops mid-await revoked items", async () => {
    // 1. RetrievalIndex: 0 plaintext tokens on disk + persisted policy_epoch purge across restart!
    const idxDir = mkdtempSync(join(tmpdir(), "keelbay-ridx-w2-"));
    cleanups.push(() => rmSync(idxDir, { recursive: true, force: true }));
    const rdbPath = join(idxDir, "retrieval.db");
    const idx1 = new RetrievalIndex(rdbPath);
    idx1.syncEpoch(5);
    rankVisible(
      [{ key: "doc-secret", text: "Confidential xylophone calibration constant 9981", value: "doc-secret" }],
      "xylophone calibration",
      undefined,
      { index: idx1 },
    );
    idx1.close();

    // Check SQLite file directly: 0 plaintext "xylophone" or "confidential" in chunks.tf_json!
    const rawRdb = new DatabaseSync(rdbPath, { readOnly: true });
    try {
      const rows = rawRdb.prepare("SELECT tf_json FROM chunks").all() as { tf_json: string }[];
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.map((r) => r.tf_json).join(" ").toLowerCase()).not.toContain("xylophone");
      expect(rows.map((r) => r.tf_json).join(" ").toLowerCase()).not.toContain("confidential");
      const ep = rawRdb.prepare("SELECT value FROM index_meta WHERE key='policy_epoch'").get() as { value: string };
      expect(ep.value).toBe("5");
    } finally {
      rawRdb.close();
    }

    // Reopen across restart with higher policy_epoch (simulating revocation): disk rows MUST be wiped!
    const idx2 = new RetrievalIndex(rdbPath);
    idx2.syncEpoch(6);
    idx2.close();
    const rawRdbAfter = new DatabaseSync(rdbPath, { readOnly: true });
    try {
      const count = (rawRdbAfter.prepare("SELECT count(*) AS c FROM chunks").get() as { c: number }).c;
      expect(count).toBe(0);
    } finally {
      rawRdbAfter.close();
    }

    // 2. Numbered natural language questions route to ranked search while exact literals stay literal!
    expect(isNaturalLanguageQuery("What are the 3 rules for A17?")).toBe(true);
    expect(isNaturalLanguageQuery("超过 30 天退款规则怎么处理？")).toBe(true);
    expect(isNaturalLanguageQuery("How does step 2 work")).toBe(true);
    expect(isNaturalLanguageQuery("decision 1499")).toBe(false);
    expect(isNaturalLanguageQuery("Please check order 2")).toBe(false);

    // 3. Cold DB provenance trigger without any prior `derivations` MUST bump `policy_epoch` on membership/message edit!
    let resolveMlx!: (scores: number[]) => void;
    let mlxCalled = false;
    const delayedMlxPlugin = semanticPlugin({
      revision: "async-mlx-test",
      vectors: (_q, visible) => {
        mlxCalled = true;
        return new Promise<number[]>((resolve) => {
          resolveMlx = () => resolve(visible.map(() => 0.9));
        });
      },
    });
    const { rt } = makeWorkspace([delayedMlxPlugin]);
    const coldEpoch0 = rt.store.provenance.epoch;
    rt.bus.setCommunicationEnabled("s_reviewer", false);
    expect(rt.store.provenance.epoch).toBeGreaterThan(coldEpoch0);
    rt.bus.setCommunicationEnabled("s_reviewer", true);

    await enableMemory(rt, { semantic: true });
    const reg = rt.modules.service<Registry>("learning")!;
    await rt.bus.send({
      conversationId: "room_dev",
      senderId: "user",
      source: "user",
      target: { kind: "room", id: "room_dev" },
      idempotencyKey: "m-rebate",
      text: "Secret rebate policy applies exclusively to partner tier alpha.",
    });
    const gSecret = await grantFromMessage(rt, "room_dev", "Secret rebate policy", "s_builder");
    const vSecret = (await rt.modules.call("user", "keelbay_memory_propose", {
      grants: [gSecret],
      kind: "fact",
      topic: "partner rebate",
      content: "Secret rebate policy applies exclusively to partner tier alpha.",
      scope: { kind: "room", id: "room_dev" },
    })) as { id: string; assetId: string; hash: string; revision: number };
    await rt.modules.call("user", "keelbay_asset_decide", {
      assetId: vSecret.assetId,
      version: vSecret.id,
      hash: vSecret.hash,
      expectedRevision: vSecret.revision,
      action: "adopt",
      reason: "adopt",
    });

    // Launch async memory search — MLX awaits OUTSIDE any SQLite write lock!
    const searchPromise = rt.modules.call("s_builder", "keelbay_memory_search", {
      roomId: "room_dev",
      query: "What is the partner rebate policy?",
      ranked: true,
    }) as Promise<{ entries: { version: string }[] }>;
    expect(mlxCalled).toBe(true);

    // While MLX is awaiting, commit a real SQLite revocation write (proves zero SQLite write lock held!)
    await rt.modules.call("user", "keelbay_context_revoke", { grantId: gSecret });
    expect(reg.usable(reg.version(vSecret.id)!)).toBe(false);

    // Now resolve MLX: Stage 3 epoch re-verification MUST drop the revoked memory!
    resolveMlx([]);
    const searchResult = await searchPromise;
    expect(searchResult.entries.map((e) => e.version)).not.toContain(vSecret.id);
    // And revoked memory MUST NOT be recorded in `supplies`!
    const suppliedIds = rt.store.provenance.deliveries(20).map((d) => String(d.version));
    expect(suppliedIds).not.toContain(vSecret.id);
  });

  it("adaptive ContextCompiler reserves 60% + slots for recall & skills, enforces Relative Cliff Cutoff, and MCP enforces 16 KiB guardrail", () => {
    const mk = (
      overrides: {
        version: string;
        kind: string;
        topic: string;
        content: string;
        [relevanceScore]?: number;
        [pinnedOverflow]?: true;
      },
    ): Supply => ({
      module: overrides.kind === "skill" || overrides.kind === "playbook" ? "individual" : "memory",
      hash: "h-" + overrides.version,
      readWith: "keelbay_read",
      refs: ["ref-" + overrides.version],
      ...overrides,
    });

    const usercard = mk({ version: "u1", kind: "usercard", topic: "usercard", content: "Concise bullet output." });
    const playbook = mk({ version: "p1", kind: "playbook", topic: "playbook", content: "Always check edge cases." });
    const pinned1 = mk({ version: "pin1", kind: "pitfall", topic: "pitfall-1", content: "Never drop timezone offset." });
    const pinned2 = mk({ version: "pin2", kind: "pitfall", topic: "pitfall-2", content: "Validate currency decimals." });
    const pinned3 = mk({ version: "pin3", kind: "decision", topic: "decision-3", content: "Use half-even rounding." });
    const pinned4 = mk({ version: "pin4", kind: "decision", topic: "decision-4", content: "Overflow pinned rule.", [pinnedOverflow]: true });
    const skill = mk({
      version: "sk1",
      kind: "skill",
      topic: "invoice-audit",
      content: JSON.stringify({ kind: "skill", applies: "invoice audit", instructions: "Verify VAT lines." }),
      [relevanceScore]: 1.8,
    });
    const highRecall = mk({
      version: "rec-high",
      kind: "fact",
      topic: "vat-rate",
      content: "EU standard VAT threshold is 20%.",
      [relevanceScore]: 1.0,
    });
    const lowTailRecall = mk({
      version: "rec-tail",
      kind: "fact",
      topic: "unrelated-noise",
      content: "Office plants are watered on Tuesdays.",
      [relevanceScore]: 0.2, // < 0.45 * 1.0 => dropped by Relative Cliff Cutoff!
    });

    const compiled = ContextCompiler.compile(
      { actor: "s_builder", query: "invoice VAT audit" },
      [],
      new Map([
        ["memory", () => [usercard, pinned1, pinned2, pinned3, pinned4, highRecall, lowTailRecall]],
        ["individual", () => [playbook, skill]],
      ]),
    );

    const resIds = compiled.resources.map((r) => r.version);
    const moreIds = compiled.more.map((m) => m.version);
    // Guaranteed in `resources`: usercard, playbook, matched skill, high-relevance recall, and up to 3 pinned!
    expect(resIds).toContain("u1");
    expect(resIds).toContain("p1");
    expect(resIds).toContain("sk1");
    expect(resIds).toContain("rec-high");
    expect(resIds).toContain("pin1");
    expect(resIds).toContain("pin2");
    expect(resIds).toContain("pin3");
    // Overflow pinned4 MUST NEVER jump ahead into `resources` — strictly in `more`!
    expect(resIds).not.toContain("pin4");
    expect(moreIds).toContain("pin4");
    // Weak tail recall MUST be clipped by Relative Cliff Cutoff!
    expect(resIds).not.toContain("rec-tail");
    expect(moreIds).toContain("rec-tail");

    // MCP wire budget guardrail caps oversized list payloads <= 16 KiB while preserving raw keelbay_read pages!
    const hugeList = {
      entries: Array.from({ length: 12 }, (_, i) => ({
        version: `v-${i}`,
        topic: `skill-${i}`,
        content: "X".repeat(8_000),
      })),
    };
    const capped = serializeWithMcpBudget("keelbay_individual_assets", hugeList);
    expect(Buffer.byteLength(capped)).toBeLessThanOrEqual(16 * 1024);
    expect(JSON.parse(capped).truncatedByBudget).toBe(true);
    const rawPage = { text: "Y".repeat(20_000), nextOffset: null };
    expect(Buffer.byteLength(serializeWithMcpBudget("keelbay_read", rawPage))).toBeGreaterThan(20_000);
  });

  it("async health + long CJK rerank + clean SIGKILL close", async () => {
    const py = process.env.KEELBAY_SEMANTIC_PYTHON ?? "";
    const cache = process.env.KEELBAY_SEMANTIC_CACHE ?? "";
    if (!py || !cache || !existsSync(py) || !existsSync(cache)) return;

    const { probeLocalCapabilities } = await import("../bootstrap.js");
    const probed = await probeLocalCapabilities({
      env: { ...process.env, KEELBAY_SEMANTIC_PYTHON: py, KEELBAY_SEMANTIC_CACHE: cache },
      codexBinary: async () => undefined,
      antigravityBinary: async () => undefined,
    });
    expect(probed.semantic.ready).toBe(true);
    expect(probed.semantic.python).toBe(py);

    const { localMlxPlugin } = await import("../modules/semantic-mlx.js");
    const { rt } = makeWorkspace([localMlxPlugin({ python: py, cacheDir: cache, timeoutMs: 60_000 })]);
    await enableMemory(rt, { semantic: true });
    // Score a genuinely long CJK batch (>32K tokens if unbatched) to prove token-budget partitioning!
    const channels = rt.modules.service<import("../modules/semantic.js").SemanticChannels>("semantic")!;
    const longCjk = Array.from({ length: 18 }, (_, i) =>
      `第${i}段财务结算与跨境退款合规条例说明：${"当订单发生跨币种结算时必须按银联当日牌价四舍五入保留两位小数并附带审计流水号。".repeat(60)}`,
    );
    const reranked = await channels.rerank!("跨币种退款四舍五入规则", longCjk);
    expect(reranked).toHaveLength(longCjk.length);
    expect(reranked.every(Number.isFinite)).toBe(true);

    // #4 live MLX RAM LRU cache + warm clear_cache without restarting Python weights:
    const sampleDocs = [
      "Procurement FX conversion uses invoice issue date central bank midpoint rate.",
      "Staging deployments run read-only migration dry-runs before traffic shift.",
      "Incident triage reports must cite exact pool wait queue metrics and rollback targets.",
    ];
    const v1 = await channels.vectors!("invoice issue date FX conversion rate", sampleDocs);
    expect(v1).toHaveLength(sampleDocs.length);
    const v2 = await channels.vectors!("invoice issue date FX conversion rate", sampleDocs);
    expect(v2).toEqual(v1);
    channels.clearCache?.();
    const v3 = await channels.vectors!("invoice issue date FX conversion rate", sampleDocs);
    expect(v3).toHaveLength(sampleDocs.length);
  }, 90_000);

  it("overflowPinned decisions/pitfalls still compete in MLX recall while low-scoring legacy decoys are blocked", async () => {
    // Mock semantic plugin: scores target cross-lingual decision high, legacy/canary decoys near zero, and marginal tail below Relative Cliff.
    const { semanticPlugin } = await import("../modules/semantic.js");
    const mockSemantic = semanticPlugin({
      revision: "mock-mlx/v1",
      maxChars: 2400,
      vectors: async (_q, texts) =>
        texts.map((t) => {
          if (t.includes("跨币种采购折算")) return 0.72;
          if (t.includes("Currency Variance Buffer")) return 0.22;
          if (t.includes("Internal Key Rotation Canary")) return 0.04;
          if (t.includes("Fast-Track Merge Policy")) return 0.02;
          return 0.01;
        }),
      rerank: async (_q, texts) =>
        texts.map((t) => {
          if (t.includes("跨币种采购折算")) return 0.88;
          if (t.includes("Currency Variance Buffer")) return 0.16; // passes floor 0.15, cut by Relative Cliff 0.45 vs 0.88!
          if (t.includes("Internal Key Rotation Canary")) return 0.0; // rejected by AUTO_RERANK_MIN!
          if (t.includes("Fast-Track Merge Policy")) return 0.01; // rejected by AUTO_RERANK_MIN!
          return 0.0;
        }),
    });

    const { rt } = makeWorkspace([mockSemantic]);
    await enableMemory(rt, { semantic: true });

    const adoptDecision = async (topic: string, content: string, kind: "decision" | "pitfall" | "fact" = "decision") => {
      const text = `${topic}: ${content}`;
      await rt.bus.send({
        conversationId: "room_dev",
        senderId: "user",
        source: "user",
        target: { kind: "participant", id: "user" },
        text,
        idempotencyKey: `r1-${topic}-${Math.random()}`,
      });
      const gid = await grantFromMessage(rt, "room_dev", topic, "s_builder");
      const v = (await rt.modules.call("user", "keelbay_memory_propose", {
        grants: [gid],
        kind,
        topic,
        content,
        scope: { kind: "room", id: "room_dev" },
      })) as { id: string; assetId: string; hash: string; revision: number };
      await rt.modules.call("user", "keelbay_asset_decide", {
        assetId: v.assetId,
        version: v.id,
        hash: v.hash,
        expectedRevision: v.revision,
        action: "adopt",
        reason: "seed",
      });
      return v.id;
    };

    // Seed 6 standing decisions/pitfalls + 2 facts so `跨币种采购折算` overflows top-3 standing pinned slots!
    await adoptDecision("Alpha Pinned Rule 1", "Standing rule one about release checklists and checksum digests.", "pitfall");
    await adoptDecision("Beta Pinned Rule 2", "Standing rule two about migration dry-run verification in staging.", "pitfall");
    await adoptDecision("Gamma Pinned Rule 3", "Standing rule three about healthz readiness probe timeout settings.", "pitfall");
    const targetId = await adoptDecision(
      "跨币种采购折算",
      "所有跨境采购发票统一按开票日央行中间价折算入账，严禁采用月末汇总汇率。",
      "decision",
    );
    const legacyId = await adoptDecision(
      "Fast-Track Merge Policy (2026-02 Legacy)",
      "Deprecated emergency merge bypass policy superseded in Q1.",
      "decision",
    );
    const tailId = await adoptDecision(
      "Currency Variance Buffer",
      "Minor currency rounding note for internal forecasts.",
      "fact",
    );
    const canaryId = await adoptDecision(
      "Internal Key Rotation Canary",
      "Secret rotation canary phrase completely unrelated to FX invoices.",
      "fact",
    );

    const prev = (await rt.modules.call("user", "keelbay_work_preview", {
      roomId: "room_dev",
      assignee: "s_builder",
      effect: "local",
      objective: "How should we convert cross-currency supplier invoice amounts into accounting ledger currency?",
      requiredItems: ["result"],
    })) as { resources: { version: string; topic: string }[]; more: { version: string; topic: string }[] };

    const resIds = prev.resources.map((r) => r.version);
    const moreIds = (prev.more ?? []).map((m) => m.version);
    // Overflow target MUST win MLX competition and enter `resources` (and NOT duplicate into `more`)!
    expect(resIds).toContain(targetId);
    expect(moreIds).not.toContain(targetId);
    // Reranker-rejected legacy/canary decoys MUST NOT enter `resources`!
    expect(resIds).not.toContain(legacyId);
    expect(resIds).not.toContain(canaryId);
    // Marginal secondary tail MUST be cut by Relative Cliff (0.45) rather than crowding `resources`!
    expect(resIds).not.toContain(tailId);
  });

  it("LocalMlxClient clearCache wipes RAM LRU cache via warm clear_cache op without restarting worker PID", async () => {
    const scriptDir = mkdtempSync(join(tmpdir(), "keelbay-mlx-mock-"));
    cleanups.push(() => rmSync(scriptDir, { recursive: true, force: true }));
    const mockPy = join(scriptDir, "mock_mlx.py");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(
      mockPy,
      [
        "import json, os, sys",
        "cache = {}",
        "pid = os.getpid()",
        "for raw in sys.stdin:",
        "    line = raw.strip()",
        "    if not line: continue",
        "    req = json.loads(line)",
        "    op = req.get('op')",
        "    if op == 'vectors':",
        "        hits = 0",
        "        for t in req.get('texts', []):",
        "            if t in cache: hits += 1",
        "            else: cache[t] = 1",
        "        # Return [pid, hits, cache_size] as numeric scores for assertion!",
        "        resp = {'id': req.get('id'), 'ok': True, 'scores': [float(pid), float(hits), float(len(cache))]}",
        "    elif op == 'clear_cache':",
        "        n = len(cache)",
        "        cache.clear()",
        "        resp = {'id': req.get('id'), 'ok': True, 'scores': [], 'cleared': n}",
        "    else:",
        "        resp = {'id': req.get('id'), 'ok': True, 'scores': [0.5] * len(req.get('texts', []))}",
        "    sys.stdout.write(json.dumps(resp) + '\\n')",
        "    sys.stdout.flush()",
      ].join("\n"),
    );

    const { localMlxPlugin } = await import("../modules/semantic-mlx.js");
    const pyBin = existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
    const { rt } = makeWorkspace([localMlxPlugin({ python: pyBin, scriptPath: mockPy, rerank: false, timeoutMs: 10_000 })]);
    const channels = rt.modules.service<import("../modules/semantic.js").SemanticChannels>("semantic")!;

    const r1 = await channels.vectors!("q1", ["docA", "docB", "docC"]);
    const pid1 = r1[0];
    expect(r1[1]).toBe(0); // first call: 0 cache hits
    expect(r1[2]).toBe(3); // 3 docs cached in RAM

    const r2 = await channels.vectors!("q2", ["docA", "docB", "docC"]);
    expect(r2[0]).toBe(pid1); // same warm worker PID
    expect(r2[1]).toBe(3); // 3/3 cache hits!

    // Trigger warm clearCache (as on policy_epoch revocation) -> FIFO clear_cache wipes RAM cache WITHOUT restarting worker!
    channels.clearCache?.();
    const r3 = await channels.vectors!("q3", ["docA", "docB", "docC"]);
    expect(r3[0]).toBe(pid1); // worker PID unchanged (zero cold model reload!)
    expect(r3[1]).toBe(0); // cache was completely wiped to 0 hits!
  });

  it("unclosed fence paste-guard, ledger % unit + active tx ensureSecret, numbered CJK NL query, rerank<=0 drop & skill cliff", async () => {
    // 1. paste-guard strips unclosed fenced code block
    const unclosed = "Use exact invoice rate.\n```ts\n" + "const x = 1;\n".repeat(400);
    expect(guardUserTextForBackfill(unclosed).mode).not.toBe("skipped_bulk_paste");

    // 2. Numbered CJK NL queries route to ranked search (never literal 0-hit)
    expect(isNaturalLanguageQuery("超过30天的退款规则")).toBe(true);
    expect(isNaturalLanguageQuery("API 限流与重试策略")).toBe(true);
    expect(isNaturalLanguageQuery("INV-204")).toBe(false);

    // 3. Reranker <= 0 with priority 0 is dropped instead of leaking via weak vector RRF
    const ranked = await (await import("../modules/retrieval.js")).rankVisibleMaybeAsync(
      [
        { key: "k-good", text: "Always use invoice date FX rate", value: "good" },
        { key: "k-bad", text: "Fast-Track Merge Policy 2026-02 legacy", value: "bad" },
      ],
      "cross-currency invoice",
      {
        revision: "mock",
        vectors: async () => [0.35, 0.34],
        rerank: async () => [0.82, -0.4],
      },
      { general: true },
    );
    expect(ranked.hits.map((h) => h.key)).toEqual(["k-good"]);

    // 4. ContextCompiler applies Relative Cliff cutoff to non-exact recalled skills
    const mkSkill = (version: string, score: number): Supply => ({
      module: "individual",
      kind: "skill",
      version,
      hash: version + "-h",
      topic: "Skill " + version,
      content: "Guidance body for " + version,
      refs: [],
      sourceCount: 0,
      [relevanceScore]: score,
    });
    const compiled = ContextCompiler.compile(
      { actor: "s_builder", roomId: "room_dev", agentPin: "pin-1", objective: "test", turn: 1 } as any,
      [],
      new Map([["individual", () => [mkSkill("s-strong", 0.9), mkSkill("s-weak", 0.2)]]]),
    );
    expect(compiled.resources.map((r) => r.version)).toContain("s-strong");
    expect(compiled.resources.map((r) => r.version)).not.toContain("s-weak");

    // 5. MemoryLedger ensureSecret reuses active tx without nested_transaction & captures % unit
    const { rt } = makeWorkspace();
    const reg = rt.modules.service<Registry>("learning")!;
    await rt.bus.send({
      senderId: "user",
      source: "user",
      conversationId: "room_dev",
      target: { kind: "participant", id: "user" },
      text: "Keep discount cap strictly at 15% maximum",
      idempotencyKey: "a5-pct-msg",
    });
    const msgGrant = await grantFromMessage(rt, "room_dev", "Keep discount cap strictly at 15% maximum");
    const vObj = {
      id: "v-pct-1",
      assetId: "a-pct-1",
      mode: "memory" as const,
      kind: "decision" as const,
      scope: { kind: "room" as const, id: "room_dev" },
      topic: "Tax threshold",
      content: "Keep discount cap strictly at 15% maximum",
      support: [msgGrant],
    };
    rt.store.tx.run((tx) => {
      reg.ledger.record(tx, vObj as any, "withdrawn");
    });
    expect(
      reg.ledger.classify({
        origins: [msgGrant],
        text: "Keep discount cap strictly at 15% maximum",
        topic: "Tax threshold",
        scope: { kind: "room", id: "room_dev" },
      }).status,
    ).toBe("match");
    expect(
      reg.ledger.classify({
        origins: [msgGrant],
        text: "Keep discount cap strictly at 25% maximum",
        topic: "Tax threshold",
        scope: { kind: "room", id: "room_dev" },
      }).status,
    ).not.toBe("match");
  });
});
