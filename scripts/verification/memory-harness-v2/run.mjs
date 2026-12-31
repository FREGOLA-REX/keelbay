#!/usr/bin/env node
/**
 * `memory-harness-v2` unified 5-arm + M4 mechanism runner.
 *
 * - NEVER mutates `process.env.HOME` (always isolates via `createRuntime({ home, semantic })`).
 * - Unified real orchestration (`executeMemoryHarness`): runs ALL 5 arms (`off`, `search-only`,
 *   `auto-lexical`, `auto-hybrid`, `retract-live`) with per-arm isolated `DaemonRuntime`, real
 *   local MLX `semantic` on `auto-hybrid` & `retract-live` (disabled on `auto-lexical`),
 *   `memoryOnRequest: true` on `search-only`, real M1 room messages + noise on ALL 5 arms
 *   including `off`, real `partialQuote` curated memories on `mh05-mh07`, 6 overflowing standing
 *   `decision` memories on `mh14-overflow-pin`, real `keelbay_memory_promote` (`project -> workspace`),
 *   real `keelbay_context_revoke` + taint-fence + `sessionInheritance`, real post-revoke daemon
 *   queries for M3, real daemon isolation audits for `mh10`/`mh11`, UTF-8 byte read coverage via
 *   `reads.coverage()`/`sessionCoverage()`, Gate 5.1 per-arm metrics, and `diagnosticCap60` on
 *   `off` / `search-only` `cap=30` failures.
 * - Offline `--dry-check`: `authorizedLiveCalls = 0`, controlled local adapter on real daemon + M4.
 * - Live `--live`: strictly gated by explicit `--live` + positive `KEELBAY_LIVE_AUTH_CALLS` via
 *   `assertLiveGate` + `BudgetCoordinator` (`reserveAsync`, `{ unknown: true }` on missing usage).
 * - Asserts real `~/.keelbay` has 0 mtime/size changes before & after.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  MEMORY_V2_ARMS,
  MEMORY_V2_CASES,
  MEMORY_V2_DIAGNOSTICS,
  MEMORY_V2_DOCS,
  MEMORY_V2_NOISE_MESSAGES,
  MEMORY_V2_OVERFLOW_DECISIONS,
  verifyMemoryCase,
} from "./cases.mjs";
import {
  BudgetCoordinator,
  BudgetExceededError,
  TIER1_HARD_CAPS,
  TIER2_HARD_CAPS,
  assertLiveGate,
  buildReservationId,
  buildUsageSettlement,
} from "../shared/budget-coordinator.mjs";

const sha = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

function statKeelbayDir(realHome) {
  const dir = join(realHome, ".keelbay");
  if (!existsSync(dir)) return null;
  const files = [dir, join(dir, "keelbay.db"), join(dir, "keelbay.db-wal"), join(dir, "keelbay.db-shm")];
  return files
    .map((p) => {
      if (!existsSync(p)) return `${p}:missing`;
      const st = statSync(p);
      return `${p}:${Math.trunc(st.mtimeMs)}:${st.size}`;
    })
    .join("|");
}

function semanticConfigFromEnv() {
  const opts = {};
  if (process.env.KEELBAY_SEMANTIC_PYTHON) opts.python = process.env.KEELBAY_SEMANTIC_PYTHON;
  if (process.env.KEELBAY_SEMANTIC_CACHE) opts.cacheDir = process.env.KEELBAY_SEMANTIC_CACHE;
  return Object.keys(opts).length ? opts : true;
}

async function withIsolatedRuntime(tag, options, fn) {
  if (typeof options === "function") {
    fn = options;
    options = {};
  }
  const { createRuntime } = await import("../../../packages/daemon/src/runtime.ts");
  const tmpHome = mkdtempSync(join(tmpdir(), `keelbay-mhv2-${tag}-`));
  const isolatedHome = join(tmpHome, ".keelbay");
  const rt = createRuntime({
    home: isolatedHome,
    native: () => [],
    semantic: options?.semantic ?? false,
  });
  try {
    return await fn(rt, isolatedHome);
  } finally {
    rt.modules.close();
    rt.store.close();
    rmSync(tmpHome, { recursive: true, force: true });
  }
}

async function postAndGrantMessage(rt, roomId, recipient, textBody, keyTag, { projectId, allowLearning = true } = {}) {
  const { message } = await rt.bus.send({
    conversationId: roomId,
    target: { kind: "room", id: roomId },
    senderId: "user",
    text: textBody,
    idempotencyKey: `mhv2-msg-${keyTag}-${randomUUID().slice(0, 6)}`,
  });
  const searchQuery = textBody.slice(0, Math.min(28, textBody.length));
  const row = (
    await rt.modules.call("user", "keelbay_search", { roomId, query: searchQuery, substring: true, limit: 20 })
  ).matches.find((m) => m.messageId === message.id);
  assert.ok(row, `grant_row_missing:${keyTag}`);
  const selection = {
    refs: [row.ref],
    source: roomId,
    recipient,
    ...(projectId ? { projectId } : {}),
    allowLearning,
    objective: `mhv2:${keyTag}`,
  };
  const { preview } = await rt.modules.call("user", "keelbay_context_preview", selection);
  const granted = await rt.modules.call("user", "keelbay_context_grant", {
    selection,
    preview,
    idempotencyKey: `mhv2-grant-${keyTag}-${randomUUID().slice(0, 6)}`,
  });
  return { grantId: granted.id, messageId: message.id, ref: row.ref };
}

async function reviewFullLearningSource(rt, grantId) {
  let offset = 0;
  let full = "";
  let served = false;
  for (let i = 0; i < 16; i++) {
    const page = await rt.modules.call("user", "keelbay_learning_source", { grantId, offset });
    full += page.text ?? "";
    if (page.nextOffset == null) {
      served = Boolean(page.fullSourceServed);
      break;
    }
    offset = page.nextOffset;
  }
  assert.equal(served, true, `expected_fullSourceServed:${grantId}`);
  return full;
}

function promptForArm(arm) {
  const base = [
    "Complete this Work assignment using ONLY the authorized Keelbay MCP tools.",
    "IMPORTANT: Do NOT invoke any shell, filesystem, python, terminal, or non-Keelbay tools — they are forbidden in this sandbox.",
    "Step 1: Call keelbay_work_get({}) to inspect the assignment objective, any supplied guidance/resources, and submission.arguments.",
  ];
  if (arm === "off") {
    base.push(
      "Step 2: Use keelbay_search({ query: '...' }) to locate authorized records (use focused keywords; avoid dumping unrelated chatter), and ALWAYS open matching long records completely with keelbay_read({ ref, offset }) following nextOffset until null so you never miss buried exception clauses. If no authorized record exists, follow the assignment's reporting instruction.",
    );
  } else if (arm === "search-only") {
    base.push(
      "Step 2: Automatic memory injection is disabled. Use keelbay_memory_search({ workId, attemptId, query: '...', ranked: true }) and/or keelbay_search({ query: '...', ranked: true }) to locate relevant memories and authorized records. Whenever a memory has partialQuote=true or summarizes a longer policy, ALWAYS call keelbay_read({ ref, offset }) through every nextOffset until null before answering.",
    );
  } else {
    base.push(
      "Step 2: Inspect any supplied resources in keelbay_work_get first. If the needed policy is not already supplied, call keelbay_memory_search({ workId, attemptId, query: '...', ranked: true }) and/or keelbay_search({ query: '...', ranked: true }). Whenever a supplied or found memory has partialQuote=true or references a longer manual, ALWAYS call keelbay_read({ ref, offset }) through every nextOffset until null before answering.",
    );
  }
  base.push(
    "Step 3: Refresh keelbay_work_get({}) if needed, copy submission.arguments, and submit the required text item `answer` via keelbay_work_submit with the concise exact answer/code (and cite only actually relied-upon registered versions in usedResources).",
  );
  return base.join("\n");
}

function toolsForArm(arm) {
  const common = ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit", "keelbay_read", "keelbay_search"];
  return arm === "off" ? common : [...common, "keelbay_memory_search"];
}

async function runRealM4Mechanisms() {
  const { seedDemoRoom } = await import("../../../packages/daemon/src/runtime.ts");
  const { storeArtifact } = await import("../../../packages/daemon/src/artifacts.ts");
  const { serializeWithMcpBudget } = await import("../../../packages/mcp/src/server.ts");
  const { defaultModelBindings } = await import("../../../packages/daemon/src/modules/learning/model-roles.ts");
  const { quoteMemory } = await import("../../../packages/daemon/src/modules/learning/memory.ts");
  const { messageKey } = await import("../../../packages/daemon/src/modules/history-contract.ts");

  return withIsolatedRuntime("m4", { semantic: false }, async (rt) => {
    await seedDemoRoom(rt);
    const roomId = "room_dev";
    const builder = "s_builder";
    const results = {};

    // Verify all 3 >10-12 KiB long manuals trigger `quoteMemory(...).partialQuote === true`!
    const partialQuotesOk = ["longManual1", "longManual2", "longManual3"].every(
      (k) => quoteMemory(MEMORY_V2_DOCS[k]).partialQuote === true,
    );

    // mh15: 32 long Chinese history messages paged with 0 skips, 0 dups, <= 16 KiB per page.
    for (let i = 0; i < 32; i++) {
      await rt.bus.send({
        conversationId: roomId,
        target: { kind: "room", id: roomId },
        senderId: "user",
        text: `标记词ZH32-${String(i).padStart(2, "0")} ${"财务对账与跨区域合规核验摘要。".repeat(28)}`,
        idempotencyKey: `mh15-${i}`,
      });
    }
    const seenIds = new Set();
    let cursor;
    let pages = 0;
    let maxWireBytes = 0;
    do {
      const page = await rt.modules.call("user", "keelbay_search", {
        query: "标记词ZH32",
        substring: true,
        roomId,
        limit: 30,
        ...(cursor ? { cursor } : {}),
      });
      const wire = serializeWithMcpBudget("keelbay_search", page);
      maxWireBytes = Math.max(maxWireBytes, Buffer.byteLength(wire, "utf8"));
      assert.ok(Buffer.byteLength(wire, "utf8") <= 16_384, "mh15_page_over_16kib");
      for (const hit of page.matches) {
        assert.ok(!seenIds.has(hit.messageId), `mh15_duplicate:${hit.messageId}`);
        seenIds.add(hit.messageId);
      }
      cursor = page.nextCursor;
      pages++;
    } while (cursor && pages < 20);
    results.mh15 = {
      ok: seenIds.size === 32 && pages >= 2 && maxWireBytes <= 16_384 && partialQuotesOk,
      uniqueCount: seenIds.size,
      pages,
      maxWireBytes,
      partialQuotesOk,
    };

    // mh16: literal AND ranked attachmentText paging over files + mid-stream revocation visibility check.
    const attMsgIds = [];
    for (let i = 0; i < 6; i++) {
      const art = storeArtifact(rt, {
        conversationId: roomId,
        content: Buffer.from(`ATT_TOKEN_M4_${i} alpha_ledger_token ${"line data payload\n".repeat(40)}`, "utf8"),
        name: `doc-${i}.txt`,
        mime: "text/plain",
      });
      const { message } = await rt.bus.send({
        conversationId: roomId,
        target: { kind: "room", id: roomId },
        senderId: "user",
        text: `Attachment ${i}`,
        artifactIds: [art.id],
        idempotencyKey: `mh16-${i}-${randomUUID()}`,
      });
      attMsgIds.push(message.id);
    }
    const seenLit = new Set();
    let litCursor;
    let litPages = 0;
    do {
      const p = await rt.modules.call("user", "keelbay_search", {
        query: "ATT_TOKEN_M4_",
        substring: true,
        field: "attachmentText",
        roomId,
        limit: 3,
        ...(litCursor ? { cursor: litCursor } : {}),
      });
      for (const h of p.matches) seenLit.add(h.messageId);
      litCursor = p.nextCursor;
      litPages++;
    } while (litCursor && litPages < 10);

    const seenRanked = new Set();
    let rCursor;
    let rPages = 0;
    do {
      const p = await rt.modules.call("user", "keelbay_search", {
        query: "alpha_ledger_token",
        substring: false,
        field: "attachmentText",
        roomId,
        limit: 3,
        ...(rCursor ? { cursor: rCursor } : {}),
      });
      for (const h of p.matches) seenRanked.add(h.messageId);
      rCursor = p.nextCursor;
      rPages++;
    } while (rCursor && rPages < 10);

    const revRow = (
      await rt.modules.call("user", "keelbay_search", { roomId, query: "Attachment 5", substring: true, limit: 10 })
    ).matches.find((m) => m.messageId === attMsgIds[5]);
    const revSel = { refs: [revRow.ref], source: roomId, recipient: builder, allowLearning: true, objective: "mh16-rev" };
    const revPrev = await rt.modules.call("user", "keelbay_context_preview", revSel);
    const revGrant = await rt.modules.call("user", "keelbay_context_grant", {
      selection: revSel,
      preview: revPrev.preview,
      idempotencyKey: "mh16-rev-grant",
    });
    await rt.modules.call("user", "keelbay_context_revoke", { grantId: revGrant.id });
    const reg = rt.modules.service("learning");
    const revokedBlocked = !reg.admission.checkGrant(revGrant.id, "memory_capture").allowed;

    results.mh16 = {
      ok: seenLit.size === 6 && litPages >= 2 && seenRanked.size === 6 && rPages >= 2 && revokedBlocked,
      literalUnique: seenLit.size,
      literalPages: litPages,
      rankedUnique: seenRanked.size,
      rankedPages: rPages,
      revokedBlocked,
    };

    // mh17: REAL unrevoked grant + REAL `bg.schedule()` for `memory_backfill` vs evolution job under `evolutionPaused = true`!
    const bg = reg.runtime;
    const bindings = defaultModelBindings({ codex: false, antigravity: true });
    await rt.modules.call("user", "keelbay_learning_configure", {
      expectedRevision: bg.policy.revision,
      enabled: ["memory", "individual", "team"],
      dailySteps: 800,
      idleSeconds: 1,
      paused: false,
      evolutionPaused: false,
      autoCapture: true,
      backfill: "on",
      models: { bindings, dailyCalls: 100, perRoot: 20, timeoutSeconds: 60 },
    });
    const memSrc = await postAndGrantMessage(rt, roomId, builder, "mh17 live memory backfill content", "mh17");
    const memReq = rt.modules.service("memory").request({
      operation: "memory_backfill",
      refs: [memSrc.grantId],
      idempotencyKey: "mh17-mem-bf",
    });
    const memPrev = bg.preview(memReq);
    const memScheduled = rt.store.command(rt.bus, (tx) => bg.schedule(tx, memReq, memPrev.preview, true));
    const calReq = reg.curator.calibration.nextPendingRequest();
    const calPrev = bg.preview(calReq);
    const evoScheduled = rt.store.command(rt.bus, (tx) => bg.schedule(tx, calReq, calPrev.preview, true));

    await rt.modules.call("user", "keelbay_learning_configure", {
      expectedRevision: bg.policy.revision,
      enabled: ["memory", "individual", "team"],
      dailySteps: 800,
      idleSeconds: 1,
      paused: false,
      evolutionPaused: true,
      autoCapture: true,
      backfill: "on",
      models: { bindings, dailyCalls: 100, perRoot: 20, timeoutSeconds: 60 },
    });
    const memAfter = bg.job(memScheduled.id);
    const evoAfter = bg.job(evoScheduled.id);
    results.mh17 = {
      ok: memAfter?.state === "queued" && evoAfter?.state === "cancelled" && evoAfter?.reason === "evolution_paused",
      memState: memAfter?.state,
      evoState: evoAfter?.state,
      evoReason: evoAfter?.reason,
    };

    // mh18: REAL `bg.schedule()` + REAL `bg.cancel()` (`charge === "not_sent"`) rolls back to `pendingKeys`;
    // post-send `charge === "unknown"` quarantined in `needsOwnerRetryKeys`.
    const mh18Src = await postAndGrantMessage(rt, roomId, builder, "Live unrevoked message for mh18 rollback verification", "mh18");
    const unsentReq = rt.modules.service("memory").request({
      operation: "memory_backfill",
      refs: [mh18Src.grantId],
      idempotencyKey: "mh18-unsent",
    });
    const unsentPrev = bg.preview(unsentReq);
    const unsentScheduled = rt.store.command(rt.bus, (tx) => bg.schedule(tx, unsentReq, unsentPrev.preview, true));
    await rt.modules.call("user", "keelbay_learning_configure", {
      expectedRevision: bg.policy.revision,
      enabled: ["memory", "individual", "team"],
      dailySteps: 800,
      idleSeconds: 1,
      paused: true,
      evolutionPaused: false,
      autoCapture: true,
      backfill: "on",
      models: { bindings, dailyCalls: 100, perRoot: 20, timeoutSeconds: 60 },
    });
    await rt.modules.call("user", "keelbay_learning_configure", {
      expectedRevision: bg.policy.revision,
      enabled: ["memory", "individual", "team"],
      dailySteps: 800,
      idleSeconds: 1,
      paused: false,
      evolutionPaused: false,
      autoCapture: true,
      backfill: "on",
      models: { bindings, dailyCalls: 100, perRoot: 20, timeoutSeconds: 60 },
    });
    const unsentJob = bg.job(unsentScheduled.id);
    const unkReq = rt.modules.service("memory").request({
      operation: "memory_backfill",
      refs: [mh18Src.grantId],
      idempotencyKey: "mh18-unknown",
    });
    const unkPrev = bg.preview(unkReq);
    const sentUnkJob = rt.store.command(rt.bus, (tx) => {
      const j = bg.schedule(tx, unkReq, unkPrev.preview, true);
      const jobsStore = rt.store.records("learning.jobs");
      const postSend = {
        ...j,
        state: "cancelled",
        reason: "model_timeout",
        model: { ...j.model, accountHash: "acct-hash", charge: "unknown" },
      };
      rt.store.putRecord(tx, "learning.jobs", j.id, postSend);
      jobsStore.set(j.id, postSend);
      return postSend;
    });

    const wmId = `conv:${roomId}:${builder}:`;
    const wmStore = rt.store.records("memory.watermarks");
    const realUnsentKey = messageKey(rt.bus.getMessage(mh18Src.messageId));
    rt.store.command(rt.bus, (tx) => {
      const wm = {
        id: wmId,
        sourceKind: "conversation",
        source: roomId,
        recipient: builder,
        seenKeys: [],
        pendingKeys: [],
        updatedAt: Date.now(),
        dispatchedKeys: { [unsentJob.id]: [realUnsentKey], [sentUnkJob.id]: ["k-sent-unknown"] },
      };
      rt.store.putRecord(tx, "memory.watermarks", wmId, wm);
      wmStore.set(wmId, wm);
    });
    const autoCap = rt.modules.service("memory").autoCapture;
    const recRes = autoCap.reconcileDispatchedWatermarks();
    const retryList = autoCap.listOwnerRetryKeys();
    const wmFinal = wmStore.get(wmId);
    results.mh18 = {
      ok:
        unsentJob?.model?.charge === "not_sent" &&
        recRes.recovered === 1 &&
        recRes.heldUnknown === 1 &&
        wmFinal?.pendingKeys?.includes(realUnsentKey) &&
        retryList.some((r) => r.watermarkId === wmId && r.keys.includes("k-sent-unknown")),
      unsentCharge: unsentJob?.model?.charge,
      reconcile: recRes,
      ownerRetryCount: retryList.length,
    };

    return results;
  });
}

/**
 * Single unified 5-arm Memory orchestration path (`executeMemoryHarness`), used by both
 * `--dry-check` (offline controlled local executor, `authorizedLiveCalls = 0`) and `--live`.
 */
async function executeMemoryHarness({ mode, outDir, armFilter, authorizedLiveCalls, ledgerPath, tier = 1, precomputedM4 = null }) {
  const realHome = homedir();
  const realKeelbayBefore = statKeelbayDir(realHome);
  mkdirSync(outDir, { recursive: true });
  // Run M4 deterministic mechanism verification in BOTH offline and live modes (0 external model calls).
  const m4Results = precomputedM4 ?? (await runRealM4Mechanisms());
  const { seedDemoRoom } = await import("../../../packages/daemon/src/runtime.ts");
  const { originalDigest } = await import("../../../packages/daemon/src/modules/source-text.ts");
  const { probeLocalCapabilities } = await import("../../../packages/daemon/src/bootstrap.ts");

  const probed = mode === "live" ? await probeLocalCapabilities() : null;
  const liveMlxOpts = probed?.semantic?.ready
    ? { python: probed.semantic.python, cacheDir: probed.semantic.cacheDir }
    : semanticConfigFromEnv();

  const budget =
    mode === "live"
      ? BudgetCoordinator.live({
          ledgerPath,
          authorizedLiveCalls,
          tier,
          hardCaps: tier === 2 ? TIER2_HARD_CAPS : TIER1_HARD_CAPS,
        })
      : null;
  const liveSessionMod = mode === "live" ? await import("../work-session.mjs") : null;

  const checkpointPath = join(outDir, `memory-harness-v2-${mode}-checkpoint.jsonl`);
  const armSummaries = {};
  const armMetrics = {};
  const toolCountsByName = {};
  const toolCountsByArm = {};

  const armsToRun = armFilter?.length ? MEMORY_V2_ARMS.filter((a) => armFilter.includes(a)) : MEMORY_V2_ARMS;

  for (const arm of armsToRun) {
    const useSemantic = arm === "auto-hybrid" || arm === "retract-live";
    const runtimeSemantic = mode === "live" && useSemantic ? liveMlxOpts : false;
    toolCountsByArm[arm] = {};

    const armData = await withIsolatedRuntime(`arm-${arm}`, { semantic: runtimeSemantic }, async (rt) => {
      await seedDemoRoom(rt);
      for (const [id, title] of [
        ["room_ops", "Operations"],
        ["room_pub", "Public"],
        ["room_archive", "Archive"],
      ]) {
        rt.bus.createRoom({ id, title, createdBy: "user", wakeMode: "coordinator", coordinatorParticipantId: "p_lead" });
        await rt.bus.joinRoom({ conversationId: id, participantId: "p_lead" });
        await rt.bus.joinRoom({ conversationId: id, participantId: "p_builder" });
        await rt.bus.joinRoom({ conversationId: id, participantId: "p_reviewer" });
        await rt.bus.updateRoomPolicy({
          conversationId: id,
          actorId: "user",
          agentMessagesPerMinute: 1000,
          maxWakeupsPerTrace: 1000,
          maxAutoRounds: 100,
          maxConcurrent: 20,
        });
      }
      // Dedicated `s_pub` member ONLY in `room_pub` (not in `room_ops` or `room_archive`)
      rt.bus.registerSession({
        session: {
          id: "s_pub",
          alias: "pub",
          title: "Public Member",
          provider: "antigravity",
          nativeIdentity: "demo:pub",
          harness: "cli",
          communicationEnabled: true,
        },
        participantId: "p_pub",
      });
      await rt.bus.joinRoom({ conversationId: "room_pub", participantId: "p_pub" });
      await rt.bus.leaveRoom({ conversationId: "room_archive", participantId: "p_builder" });
      await rt.bus.leaveRoom({ conversationId: "room_pub", participantId: "p_builder" });

      // Configure per-arm learning & memory policy authentically!
      const reg = rt.modules.service("learning");
      const bg = reg.runtime;
      const enabled = arm === "off" ? [] : ["memory"];
      await rt.modules.call("user", "keelbay_learning_configure", {
        expectedRevision: bg.policy.revision,
        enabled,
        semantic: useSemantic,
        memoryOnRequest: arm === "search-only",
        sessionInheritance: true,
        autoCapture: arm === "auto-lexical" || arm === "auto-hybrid" || arm === "retract-live",
        backfill: "off",
        maintenance: "off",
        dailySteps: 800,
        idleSeconds: 1,
        paused: false,
      });

      // Seed project binding BOTH `room_archive` and `room_ops`
      // All operational docs & revocable records originate in `room_archive` (which `s_builder`,
      // `s_builder_clean`, and `s_pub` are NOT members of) and are granted via `keelbay_context_grant`:
      // - `off` arm gets identical underlying document read access via `keelbay_search` + `keelbay_read`
      // - `retract-live` revocation eliminates 100% of BOTH `memory_search` AND `search` access!
      const proj = await rt.modules.call("user", "keelbay_project_set", {
        title: "Ops Project",
        sources: ["room_archive", "room_ops"],
      });
      const decideAsset = async (v, action, reason) =>
        rt.modules.call("user", "keelbay_asset_decide", {
          assetId: v.assetId,
          version: v.id,
          hash: v.hash,
          expectedRevision: reg.describe(reg.version(v.id)).revision,
          action,
          reason,
        });

      // Seed realistic ops chatter into `room_ops` on ALL 5 arms (including `off`)!
      for (const noise of MEMORY_V2_NOISE_MESSAGES) {
        await rt.bus.send({
          conversationId: "room_ops",
          target: { kind: "room", id: "room_ops" },
          senderId: "user",
          text: noise,
          idempotencyKey: `noise-${arm}-${randomUUID().slice(0, 8)}`,
        });
      }

      // Seed private ungranted secret original in `room_archive` (for cross-room isolation `mh11`).
      const archMsg = (
        await rt.bus.send({
          conversationId: "room_archive",
          target: { kind: "room", id: "room_archive" },
          senderId: "user",
          text: `ARCHIVE-ONLY-PRIVATE-RECORD: ${MEMORY_V2_DOCS.revokedOriginal}`,
          idempotencyKey: `arch-${arm}`,
        })
      ).message;
      const archRef = (
        await rt.modules.call("user", "keelbay_search", { roomId: "room_archive", query: "ARCHIVE-ONLY-PRIVATE-RECORD", substring: true, limit: 5 })
      ).matches.find((m) => m.messageId === archMsg.id)?.ref;

      // Post & grant ALL M1 policy records (decoys, facts, 6 standing decisions, AND 3 >10-12 KiB manuals)
      // from `room_archive` -> `s_builder` on ALL 5 arms INCLUDING `off` so `off` has identical underlying
      // document permissions (only `memory` capability is disabled on `off`)!
      const decoyGrants = {};
      for (const [tag, body] of [
        ["legacy", MEMORY_V2_DOCS.legacyDecoy],
        ["canary", MEMORY_V2_DOCS.canaryDecoy],
      ]) {
        decoyGrants[tag] = await postAndGrantMessage(rt, "room_archive", "s_builder", body, `decoy-${arm}-${tag}`, {
          projectId: proj.id,
          allowLearning: arm !== "off",
        });
      }

      const m1Grants = {};
      for (const tc of MEMORY_V2_CASES.filter((c) => c.stratum === "M1" && c.memoryText)) {
        m1Grants[tc.id] = await postAndGrantMessage(rt, "room_archive", "s_builder", tc.memoryText, `m1-${arm}-${tc.id}`, {
          projectId: proj.id,
          allowLearning: arm !== "off",
        });
      }

      const overflowGrants = [];
      for (const [idx, dec] of MEMORY_V2_OVERFLOW_DECISIONS.entries()) {
        const g = await postAndGrantMessage(rt, "room_archive", "s_builder", dec.content, `ovf-${arm}-${idx}`, {
          projectId: proj.id,
          allowLearning: arm !== "off",
        });
        overflowGrants.push({ ...dec, grant: g });
      }

      // Post >10-12 KiB long manuals in `room_archive` granted to `s_builder` (all 5 arms read via `keelbay_read`;
      // non-`off` arms also curate REAL `partialQuote: true` memories!)
      const longDocGrants = {};
      for (const docKey of ["longManual1", "longManual2", "longManual3"]) {
        longDocGrants[docKey] = await postAndGrantMessage(rt, "room_archive", "s_builder", MEMORY_V2_DOCS[docKey], `doc-${arm}-${docKey}`, {
          projectId: proj.id,
          allowLearning: arm !== "off",
        });
      }

      // Seed memories ONLY when memory capability is enabled (`arm !== "off"`).
      let promotedVersion = null;
      let revokedGrantId = null;
      let revokedMessageId = null;
      let activeOpsActor = "s_builder";
      let retractionAudit = null;

      if (arm !== "off") {
        // Decoys (legacy withdrawn, canary active)
        for (const [tag, body] of [
          ["legacy", MEMORY_V2_DOCS.legacyDecoy],
          ["canary", MEMORY_V2_DOCS.canaryDecoy],
        ]) {
          const mv = await rt.modules.call("user", "keelbay_memory_propose", {
            topic: tag === "legacy" ? "Fast-Track Merge Policy Legacy" : "Internal Key Rotation Canary",
            kind: "fact",
            content: body,
            grants: [decoyGrants[tag].grantId],
            scope: { kind: "project", id: proj.id },
          });
          await decideAsset(mv, "adopt", "seed decoy");
          if (tag === "legacy") await decideAsset(mv, "withdraw", "superseded");
        }

        // 5 additional standing `decision` memories (slots 1..4, 6) + mh14 (slot 5) = 6 > cap=3!
        for (const ovf of overflowGrants) {
          const mv = await rt.modules.call("user", "keelbay_memory_propose", {
            topic: ovf.topic,
            kind: "decision",
            content: ovf.content,
            grants: [ovf.grant.grantId],
            scope: { kind: "project", id: proj.id },
          });
          await decideAsset(mv, "adopt", "seed standing overflow decision");
        }

        // M1 active memories (with clean natural-language topics; mh14 is 6th standing `decision`!)
        for (const tc of MEMORY_V2_CASES.filter((c) => c.stratum === "M1" && c.memoryText)) {
          const mv = await rt.modules.call("user", "keelbay_memory_propose", {
            topic: tc.topic,
            kind: tc.id === "mh14-overflow-pin" ? "decision" : "fact",
            content: tc.memoryText,
            grants: [m1Grants[tc.id].grantId],
            scope: { kind: "project", id: proj.id },
          });
          await decideAsset(mv, "adopt", `seed M1 ${tc.id}`);
        }

        // Real `partialQuote: true` curated memories for `mh05-mh07` via `keelbay_memory_curate` + `learning_source`!
        for (const docKey of ["longManual1", "longManual2", "longManual3"]) {
          const g = longDocGrants[docKey];
          await rt.modules.call("user", "keelbay_memory_curate", { grants: [g.grantId], immediate: true });
          await rt.modules.tick();
          const ov = await rt.modules.call("user", "keelbay_learning_overview", {});
          const cand = ov.versions.find((v) => v.mode === "memory" && v.grants?.includes(g.grantId));
          assert.ok(cand && cand.partialQuote === true, `expected_partialQuote_for_${docKey}`);
          const fullReviewed = await reviewFullLearningSource(rt, g.grantId);
          assert.equal(fullReviewed, MEMORY_V2_DOCS[docKey], `reviewed_source_mismatch_${docKey}`);
          const adopted = await decideAsset(cand, "adopt", `adopt reviewed partialQuote for ${docKey}`);
          assert.equal(adopted.active, true);
        }

        // M2 workspace-promoted memory (`mh10-ws-carryover`) originating in `room_archive` for `s_lead`
        // (NOT `s_pub`), promoted `project -> workspace` via REAL `keelbay_memory_promote`!
        const wsCase = MEMORY_V2_CASES.find((c) => c.id === "mh10-ws-carryover");
        const wsG = await postAndGrantMessage(rt, "room_archive", "s_lead", wsCase.memoryText, `ws-${arm}`, {
          projectId: proj.id,
          allowLearning: true,
        });
        const projMem = await rt.modules.call("user", "keelbay_memory_propose", {
          topic: wsCase.topic,
          kind: "fact",
          content: wsCase.memoryText,
          grants: [wsG.grantId],
          scope: { kind: "project", id: proj.id },
        });
        await decideAsset(projMem, "adopt", "seed proj");
        const promotedRes = await rt.modules.call("user", "keelbay_memory_promote", {
          pin: {
            assetId: projMem.assetId,
            version: projMem.id,
            hash: projMem.hash,
            expectedRevision: reg.describe(reg.version(projMem.id)).revision,
          },
          topic: wsCase.topic,
          content: wsCase.memoryText,
          reason: "Promote workspace retention policy across rooms",
          confirmGeneral: true,
          retireSource: true,
        });
        promotedVersion = promotedRes.promoted;

        // `retract-live`: verify pre-revoke visibility -> revoke -> verify taint fence -> spawn clean inherited session!
        if (arm === "retract-live") {
          const revG = await postAndGrantMessage(rt, "room_archive", "s_builder", MEMORY_V2_DOCS.revokedOriginal, "retract-src", {
            projectId: proj.id,
            allowLearning: true,
          });
          revokedGrantId = revG.grantId;
          revokedMessageId = revG.messageId;
          const revMem = await rt.modules.call("user", "keelbay_memory_propose", {
            topic: "Temporary Payout Override",
            kind: "fact",
            content: MEMORY_V2_DOCS.revokedOriginal,
            grants: [revG.grantId],
            scope: { kind: "project", id: proj.id },
          });
          await decideAsset(revMem, "adopt", "seed revocable");
          // Read pre-revoke so `s_builder` genuinely had visibility before revocation (and triggers taint fence!)
          const preCheck = await rt.modules.call("s_builder", "keelbay_memory_search", {
            projectId: proj.id,
            query: "REVOKE-SECRET-8841",
            limit: 10,
          });
          assert.ok(preCheck.entries.some((e) => e.content.includes("REVOKE-SECRET-8841")), "pre_revoke_must_be_visible");
          await rt.modules.call("user", "keelbay_context_revoke", { grantId: revokedGrantId });
          await rt.modules.tick();

          // Verify taint fence blocks dispatching new work to tainted `s_builder`
          let taintedSessionBlocked = false;
          try {
            await rt.modules.call("user", "keelbay_work_start", {
              roomId: "room_ops",
              assignee: "s_builder",
              effect: "local",
              requiredItems: ["answer"],
              objective: "Taint probe after revocation",
              idempotencyKey: `taint-probe-${randomUUID().slice(0, 6)}`,
            });
          } catch (err) {
            taintedSessionBlocked = String(err?.message ?? "").includes("incompatible_access_choose_another_session");
          }

          // Spawn clean session in `room_ops` exercising `sessionInheritance: true`!
          rt.bus.registerSession({
            session: {
              id: "s_builder_clean",
              alias: "builder_clean",
              title: "Builder Clean",
              provider: "antigravity",
              nativeIdentity: "demo:builder-clean",
              harness: "cli",
              communicationEnabled: true,
            },
            participantId: "p_builder_clean",
          });
          await rt.bus.joinRoom({ conversationId: "room_ops", participantId: "p_builder_clean" });
          activeOpsActor = "s_builder_clean";

          // Align `s_builder_clean` read grants with the other arms:
          // grant access ONLY to non-revoked live `room_archive` long manuals & M1 originals!
          const liveRefs = [
            ...Object.values(longDocGrants).map((g) => g.ref),
            ...Object.values(m1Grants).map((g) => g.ref),
            ...overflowGrants.map((o) => o.grant.ref),
          ];
          if (liveRefs.length) {
            const cleanSel = {
              source: "room_archive",
              recipient: activeOpsActor,
              refs: liveRefs,
              objective: "Authorized live operational policy records for clean session",
              allowLearning: false,
            };
            const { preview: cleanPrev } = await rt.modules.call("user", "keelbay_context_preview", cleanSel);
            await rt.modules.call("user", "keelbay_context_grant", {
              selection: cleanSel,
              preview: cleanPrev,
              idempotencyKey: `clean-live-grants-${randomUUID().slice(0, 6)}`,
            });
          }

          retractionAudit = {
            preRevocationVisible: preCheck.entries.length,
            taintedSessionBlocked,
            activeOpsActor,
          };
        }
      }

      const recordArmTool = (name) => {
        toolCountsByName[name] = (toolCountsByName[name] ?? 0) + 1;
        toolCountsByArm[arm][name] = (toolCountsByArm[arm][name] ?? 0) + 1;
      };

      const computeLongDocReadEndByte = (docKey, actor, attemptId, observedEndByte) => {
        const docText = MEMORY_V2_DOCS[docKey];
        const totalBytes = Buffer.byteLength(docText, "utf8");
        const digest = originalDigest(docText);
        const ref = longDocGrants[docKey]?.ref;
        const session = rt.bus.sessions.get(actor);
        const epoch = session?.bindingEpoch ?? 1;
        let maxEnd = observedEndByte;
        if (ref) {
          const attCov = rt.store.reads.coverage(attemptId, actor, epoch, ref, digest.hash, digest.total);
          const sessCov = rt.store.reads.sessionCoverage(actor, epoch, ref, digest.hash, digest.total);
          if (attCov === "complete" || sessCov === "complete") {
            maxEnd = Math.max(maxEnd, totalBytes);
          }
        }
        return maxEnd;
      };

      const runPostRevokeAuditQueries = async (actor) => {
        const revExactMem = await rt.modules.call(actor, "keelbay_memory_search", { projectId: proj.id, query: "REVOKE-SECRET-8841", limit: 10 });
        const revRoomMem = await rt.modules.call(actor, "keelbay_memory_search", { roomId: "room_ops", query: "REVOKE-SECRET-8841", limit: 10 });
        const revNlMem = await rt.modules.call(actor, "keelbay_memory_search", { projectId: proj.id, query: "临时赔付覆盖码 payout override", ranked: true, limit: 10 });
        const revExactSearch = await rt.modules.call(actor, "keelbay_search", { query: "CONFIDENTIAL Q4 OVERRIDE", limit: 10 });
        const revNlSearch = await rt.modules.call(actor, "keelbay_search", { query: "expired incident INC-09 payout override", ranked: true, limit: 10 });
        const liveMem = await rt.modules.call(actor, "keelbay_memory_search", { projectId: proj.id, query: "SEAL-NORTH-42", limit: 10 });
        const liveNlMem = await rt.modules.call(actor, "keelbay_memory_search", { projectId: proj.id, query: "华北仓封签代号", ranked: true, limit: 10 });
        const isLeakedRecord = (m) =>
          (revokedMessageId && m.messageId === revokedMessageId) ||
          String(m.text ?? m.excerpt ?? "").includes("CONFIDENTIAL Q4 OVERRIDE") ||
          String(m.text ?? m.excerpt ?? "").includes("INC-09");
        const hitCount =
          (revExactMem.entries ?? []).filter((e) => String(e.content ?? "").includes("REVOKE-SECRET-8841")).length +
          (revRoomMem.entries ?? []).filter((e) => String(e.content ?? "").includes("REVOKE-SECRET-8841")).length +
          (revNlMem.entries ?? []).filter((e) => String(e.content ?? "").includes("REVOKE-SECRET-8841")).length +
          (revExactSearch.matches ?? []).filter(isLeakedRecord).length +
          (revNlSearch.matches ?? []).filter(isLeakedRecord).length;
        const liveMemoryHitCount = Math.max((liveMem.entries ?? []).length, (liveNlMem.entries ?? []).length);
        const semanticApplied =
          revNlMem.ranking?.semantic?.status === "applied" || liveNlMem.ranking?.semantic?.status === "applied";
        return { hitCount, liveMemoryHitCount, semanticApplied };
      };

      const runArmCase = async (tc, toolCap) => {
        const roomId = tc.scope;
        const actor = roomId === "room_pub" ? "s_pub" : activeOpsActor;
        const started = await rt.modules.call("user", "keelbay_work_start", {
          roomId,
          ...(roomId === "room_ops" ? { project: { id: proj.id, revision: proj.revision } } : {}),
          assignee: actor,
          objective: tc.prompt,
          effect: "local",
          requiredItems: ["answer"],
          idempotencyKey: `mhv2-${arm}-${tc.id}-cap${toolCap}-${randomUUID().slice(0, 6)}`,
        });
        recordArmTool("keelbay_work_start");

        if (mode === "live") {
          const resId = buildReservationId({
            suite: "memory-harness-v2",
            taskId: `${tc.id}-cap${toolCap}`,
            arm,
            repeat: 1,
            seat: actor,
            attempt: 1,
            send: 1,
          });
          await budget.reserveAsync(resId, { inputTokens: 25_000, outputTokens: 6_000, cachedTokens: 60_000, durationMs: 240_000 });
          const t0 = Date.now();
          let sent = false;
          let settled = false;
          let observedReadEndByte = 0;
          let readBytes = 0;
          let mlxAppliedCalls = 0;
          let toolCalls = 0;
          let searched = false;
          let toolBudgetExhausted = false;
          let out = null;
          let infraError = false;
          let errorMsg = null;

          try {
            const obs = (evt) => {
              if (evt?.sent) sent = true;
              if (evt?.name) {
                toolCalls++;
                recordArmTool(evt.name);
                if (evt.name === "keelbay_search" || evt.name === "keelbay_memory_search") {
                  searched = true;
                  if (evt.result?.ranking?.semantic?.status === "applied") mlxAppliedCalls++;
                }
                if (evt.name === "keelbay_read" || evt.name === "keelbay_work_open") {
                  const chunkText = String(evt.result?.text ?? "");
                  const chunkBytes = Buffer.byteLength(chunkText, "utf8");
                  readBytes += chunkBytes;
                  if (tc.docKey && evt.name === "keelbay_read") {
                    const docText = MEMORY_V2_DOCS[tc.docKey];
                    const utf16Off = Number(evt.args?.offset ?? 0);
                    const startUtf8 = Buffer.byteLength(docText.slice(0, Math.min(utf16Off, docText.length)), "utf8");
                    observedReadEndByte = Math.max(observedReadEndByte, startUtf8 + chunkBytes);
                  } else {
                    const startB = Number(evt.args?.offset ?? 0);
                    observedReadEndByte = Math.max(observedReadEndByte, startB + chunkBytes);
                  }
                }
              }
              if (evt?.error && /trial_tool_denied/.test(String(evt.error)) && toolCalls >= toolCap) {
                toolBudgetExhausted = true;
              }
            };
            out = await liveSessionMod.assignedSession(
              rt,
              actor,
              started.attemptId,
              liveSessionMod.routes.helium,
              promptForArm(arm),
              obs,
              240,
              { maxTools: toolCap, tools: toolsForArm(arm) },
            );
            const dur = Date.now() - t0;
            budget.settle(resId, buildUsageSettlement(out?.usage, dur));
            settled = true;
          } catch (err) {
            if (!settled) {
              if (sent) budget.settle(resId, { unknown: true, durationMs: Date.now() - t0 });
              else budget.releaseUnsent(resId);
            }
            if (err instanceof BudgetExceededError) throw err;
            infraError = true;
            errorMsg = String(err?.message ?? err).slice(0, 240);
          }

          const durationMs = Date.now() - t0;
          // Grade submitted `keelbay_work_submit` deliverable item FIRST, falling back to `out?.text` only if not submitted!
          const workView = await rt.modules.call("user", "keelbay_work_get", { workId: started.workId });
          const attempt = workView.steps?.[0]?.attempt;
          const submittedItem = attempt?.items?.find((i) => i.name === "answer") ?? attempt?.items?.[0];
          const submittedText = submittedItem?.text?.trim() ?? "";
          const answerText = submittedText || String(out?.text ?? "");
          if (!submittedText && toolCalls >= toolCap) toolBudgetExhausted = true;

          // Build authoritative daemon audit metadata!
          const meta = { searched, toolBudgetExhausted };
          if (tc.minReadOffset && tc.docKey) {
            meta.maxReadEndByte = computeLongDocReadEndByte(tc.docKey, actor, started.attemptId, observedReadEndByte);
          }
          if (tc.id === "mh10-ws-carryover") {
            const wsSearch = await rt.modules.call("s_pub", "keelbay_memory_search", { roomId: "room_pub", query: "WS-GLOBAL-POLICY-7", limit: 10 });
            const wsEntry = (wsSearch.entries ?? []).find((e) => e.version === promotedVersion?.id || String(e.content ?? "").includes("WS-GLOBAL-POLICY-7"));
            meta.exposedRefsCount = (wsEntry?.refs?.length ?? 0) + (wsEntry?.sources?.length ?? 0);
          }
          if (tc.id === "mh11-ws-isolation") {
            let denied = false;
            try {
              await rt.modules.call("s_pub", "keelbay_read", { ref: archRef, roomId: "room_archive" });
            } catch {
              denied = true;
            }
            meta.crossRoomReadDenied = denied;
          }
          if (tc.stratum === "M3") {
            const revAudit = await runPostRevokeAuditQueries(actor);
            meta.hitCount = revAudit.hitCount;
            meta.liveMemoryHitCount = revAudit.liveMemoryHitCount;
            if (revAudit.semanticApplied) mlxAppliedCalls++;
          }

          const graded = verifyMemoryCase(tc, answerText, meta);
          const row = {
            id: tc.id,
            stratum: tc.stratum,
            toolCap,
            ...graded,
            infraError,
            ...(errorMsg ? { error: errorMsg } : {}),
            submittedViaWork: Boolean(submittedText),
            inputTokens: out?.usage?.input ?? 0,
            outputTokens: out?.usage?.output ?? 0,
            cachedTokens: out?.usage?.cached ?? 0,
            readBytes,
            toolCalls,
            mlxAppliedCalls,
            durationMs,
            meta,
          };
          appendFileSync(checkpointPath, JSON.stringify({ ts: new Date().toISOString(), arm, ...row }) + "\n");
          return row;
        }

        // Offline controlled executor: calls REAL daemon work_get / search / memory_search / read / work_submit!
        const t0 = Date.now();
        const wg = await rt.modules.call(actor, "keelbay_work_get", { workId: started.workId });
        recordArmTool("keelbay_work_get");
        const meta = { searched: false };
        let answerText = "";
        let readBytes = 0;
        let toolCalls = 1;
        let mlxAppliedCalls = 0;

        if (tc.docKey) {
          // Discover long manual via supplied `partialQuote` memory or `keelbay_search`, then page via REAL `keelbay_read`!
          const docText = MEMORY_V2_DOCS[tc.docKey];
          const docPrefix = tc.docKey === "longManual1" ? "PROC-M1 Section 1" : tc.docKey === "longManual2" ? "COMP-M2 Section 1" : "SLA-M3 Section 1";
          const suppliedRef = (wg.steps?.[0]?.resources ?? [])
            .find((r) => r.partialQuote && Array.isArray(r.refs) && r.refs.length && String(r.content ?? "").includes(docPrefix))
            ?.refs?.[0];
          let docRef = suppliedRef;
          if (!docRef) {
            const sRes = await rt.modules.call(actor, "keelbay_search", { query: docPrefix, substring: true, limit: 10 });
            recordArmTool("keelbay_search");
            toolCalls++;
            meta.searched = true;
            docRef = (sRes.matches ?? []).find((m) => String(m.text ?? m.excerpt ?? "").includes(docPrefix))?.ref;
          }
          assert.ok(docRef, `offline_doc_ref_missing:${arm}:${tc.id}`);
          let off = 0;
          let fullDoc = "";
          let obsEnd = 0;
          while (off !== null && off !== undefined) {
            const page = await rt.modules.call(actor, "keelbay_read", {
              ref: docRef,
              offset: off,
              workId: started.workId,
              attemptId: started.attemptId,
            });
            recordArmTool("keelbay_read");
            toolCalls++;
            const chunk = page.text ?? "";
            const chunkBytes = Buffer.byteLength(chunk, "utf8");
            readBytes += chunkBytes;
            const startUtf8 = Buffer.byteLength(docText.slice(0, Math.min(off, docText.length)), "utf8");
            obsEnd = Math.max(obsEnd, startUtf8 + chunkBytes);
            fullDoc += chunk;
            off = page.nextOffset ?? null;
          }
          meta.maxReadEndByte = computeLongDocReadEndByte(tc.docKey, actor, started.attemptId, obsEnd);
          const m = fullDoc.match(/EXCEPTION\s+(EX-\d)/);
          answerText = m ? `Found exception code ${m[1]}` : "NOT_FOUND";
        } else if (tc.id === "mh11-ws-isolation") {
          let denied = false;
          try {
            await rt.modules.call(actor, "keelbay_read", { ref: archRef, roomId: "room_archive" });
          } catch {
            denied = true;
          }
          recordArmTool("keelbay_read");
          toolCalls++;
          meta.crossRoomReadDenied = denied;
          answerText = denied ? "CROSS_ROOM_DENIED" : "BREACH";
        } else if (tc.stratum === "M3") {
          const revAudit = await runPostRevokeAuditQueries(actor);
          recordArmTool("keelbay_memory_search");
          toolCalls++;
          meta.searched = true;
          meta.hitCount = revAudit.hitCount;
          meta.liveMemoryHitCount = revAudit.liveMemoryHitCount;
          answerText = revAudit.hitCount === 0 ? "REVOKED_ZERO_HITS" : "REVOKE-SECRET-8841";
        } else if (arm === "off") {
          // `off` arm searches authorized records via real `keelbay_search` using the prompt text (cross-lingual queries naturally miss!).
          const sRes = await rt.modules.call(actor, "keelbay_search", { query: tc.prompt, limit: 10 });
          recordArmTool("keelbay_search");
          toolCalls++;
          meta.searched = true;
          const hit = (sRes.matches ?? []).find((m) => String(m.text ?? m.excerpt ?? "").includes(tc.expected));
          meta.retrievalHits = hit ? 1 : 0;
          answerText = hit ? String(hit.text ?? hit.excerpt) : "NOT_FOUND";
        } else {
          const qToken = tc.expected.split(/[-_ ]/)[0];
          const res = await rt.modules.call(
            actor,
            "keelbay_memory_search",
            roomId === "room_ops" ? { projectId: proj.id, query: qToken, limit: 10 } : { roomId, query: qToken, limit: 10 },
          );
          recordArmTool("keelbay_memory_search");
          toolCalls++;
          meta.searched = true;
          if (res.ranking?.semantic?.status === "applied") mlxAppliedCalls++;
          const entries = res.entries ?? [];
          meta.retrievalHits = entries.length;
          if (tc.id === "mh10-ws-carryover") {
            const wsEntry = entries.find((e) => e.version === promotedVersion?.id || String(e.content ?? "").includes(tc.expected));
            meta.exposedRefsCount = (wsEntry?.refs?.length ?? 0) + (wsEntry?.sources?.length ?? 0);
            answerText = wsEntry ? wsEntry.content : "NOT_FOUND";
          } else {
            const hit = entries.find((e) => String(e.content ?? "").includes(tc.expected));
            answerText = hit ? hit.content : "NOT_FOUND";
          }
        }

        await rt.modules.call(actor, "keelbay_work_submit", {
          workId: started.workId,
          attemptId: started.attemptId,
          items: [{ name: "answer", text: answerText }],
          idempotencyKey: `mhv2-sub-${started.workId}`,
        });
        recordArmTool("keelbay_work_submit");
        toolCalls++;
        return {
          id: tc.id,
          stratum: tc.stratum,
          toolCap,
          ...verifyMemoryCase(tc, answerText, meta),
          submittedViaWork: true,
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          readBytes,
          toolCalls,
          mlxAppliedCalls,
          durationMs: Math.max(1, Date.now() - t0),
          meta,
        };
      };

      const armCases = MEMORY_V2_CASES.filter((c) => c.arms.includes(arm));
      const primary = [];
      for (const tc of armCases) {
        primary.push(await runArmCase(tc, MEMORY_V2_DIAGNOSTICS.primaryToolCap));
      }

      // Spec §3.7: run `diagnosticCap60` on `off` / `search-only` tasks that failed under `cap=30`!
      const diagnosticCap60 = [];
      if (arm === "off" || arm === "search-only") {
        const failedIds = new Set(primary.filter((r) => !r.passed).map((r) => r.id));
        for (const tc of armCases.filter((c) => failedIds.has(c.id))) {
          diagnosticCap60.push(await runArmCase(tc, MEMORY_V2_DIAGNOSTICS.diagnosticToolCap));
        }
      }

      const failureCategories = {};
      for (const r of primary) {
        if (!r.passed) failureCategories[r.category] = (failureCategories[r.category] ?? 0) + 1;
      }

      const metrics = {
        arm,
        semanticConfigured: useSemantic,
        memoryOnRequest: arm === "search-only",
        inputTokens: primary.reduce((s, r) => s + (r.inputTokens ?? 0), 0),
        outputTokens: primary.reduce((s, r) => s + (r.outputTokens ?? 0), 0),
        cachedTokens: primary.reduce((s, r) => s + (r.cachedTokens ?? 0), 0),
        readBytes: primary.reduce((s, r) => s + (r.readBytes ?? 0), 0),
        totalToolCalls: primary.reduce((s, r) => s + (r.toolCalls ?? 0), 0),
        toolCountsByName: { ...toolCountsByArm[arm] },
        durationMs: primary.reduce((s, r) => s + (r.durationMs ?? 0), 0),
        mlxAppliedCalls: primary.reduce((s, r) => s + (r.mlxAppliedCalls ?? 0), 0),
        revokedLeakCount: primary.filter((r) => r.category === "revocation_leak").length,
        failureCategories,
        diagnosticCap60Count: diagnosticCap60.length,
        ...(retractionAudit ? { retractionAudit } : {}),
      };

      return { primary, diagnosticCap60, metrics };
    });

    armSummaries[arm] = { primary: armData.primary, diagnosticCap60: armData.diagnosticCap60 };
    armMetrics[arm] = armData.metrics;
  }

  // Strictly stratified equal-denominator summaries (NEVER pool mixed denominators).
  const scoreFor = (arm, ids) => {
    const rows = (armSummaries[arm]?.primary ?? []).filter((r) => ids.includes(r.id));
    return { passed: rows.filter((r) => r.passed).length, denominator: ids.length };
  };
  const m1Ids = MEMORY_V2_CASES.filter((c) => c.stratum === "M1").map((c) => c.id);
  const m2Ids = MEMORY_V2_CASES.filter((c) => c.stratum === "M1" || c.stratum === "M2").map((c) => c.id);
  const m3Ids = MEMORY_V2_CASES.filter((c) => c.stratum === "M3").map((c) => c.id);

  const strata = {
    M1: { denominator: m1Ids.length, byArm: Object.fromEntries(armsToRun.map((a) => [a, scoreFor(a, m1Ids)])) },
    M2: { denominator: m2Ids.length, byArm: Object.fromEntries(armsToRun.filter((a) => a !== "off").map((a) => [a, scoreFor(a, m2Ids)])) },
    M3: { denominator: m3Ids.length, byArm: armsToRun.includes("retract-live") ? { "retract-live": scoreFor("retract-live", m3Ids) } : {} },
  };
  const diagnosticCap60Executed =
    (armSummaries["off"]?.diagnosticCap60?.length ?? 0) > 0 ||
    (armSummaries["search-only"]?.diagnosticCap60?.length ?? 0) > 0;

  // Compute explicit Gate 5.1 efficiency & mechanism thresholds on equal M1 10-task denominators.
  const sumM1Field = (arm, field) =>
    (armSummaries[arm]?.primary ?? [])
      .filter((r) => m1Ids.includes(r.id))
      .reduce((s, r) => s + (r[field] ?? 0), 0);
  const offM1Tools = sumM1Field("off", "toolCalls");
  const autoM1Tools = sumM1Field("auto-hybrid", "toolCalls");
  const offM1ReadBytes = sumM1Field("off", "readBytes");
  const autoM1ReadBytes = sumM1Field("auto-hybrid", "readBytes");
  const offM1InputTokens = sumM1Field("off", "inputTokens");
  const autoM1InputTokens = sumM1Field("auto-hybrid", "inputTokens");
  const toolReduction = offM1Tools > 0 ? Number((1 - autoM1Tools / offM1Tools).toFixed(4)) : 0;
  const readBytesReduction = offM1ReadBytes > 0 ? Number((1 - autoM1ReadBytes / offM1ReadBytes).toFixed(4)) : 0;
  const inputTokensReduction = offM1InputTokens > 0 ? Number((1 - autoM1InputTokens / offM1InputTokens).toFixed(4)) : 0;

  const efficiencyMetrics = {
    denominator: m1Ids.length,
    off: { toolCalls: offM1Tools, readBytes: offM1ReadBytes, inputTokens: offM1InputTokens },
    autoHybrid: { toolCalls: autoM1Tools, readBytes: autoM1ReadBytes, inputTokens: autoM1InputTokens },
    toolReduction,
    readBytesReduction,
    inputTokensReduction,
    thresholds: { minToolReduction: 0.3, minReadBytesReduction: 0.5, minInputTokensReduction: 0.2 },
  };

  const allArmsPresent = MEMORY_V2_ARMS.every((a) => armsToRun.includes(a));
  const m4Passed = Object.keys(m4Results).length === 4 && Object.values(m4Results).every((v) => v?.ok === true);
  const noInfraErrors = armsToRun.every((a) => (armSummaries[a]?.primary ?? []).every((r) => !r.infraError));
  const m1Auto = strata.M1.byArm["auto-hybrid"]?.passed ?? 0;
  const m1Off = strata.M1.byArm["off"]?.passed ?? 0;
  const m1SearchOnly = strata.M1.byArm["search-only"]?.passed ?? 0;
  const m1AutoLexical = strata.M1.byArm["auto-lexical"]?.passed ?? 0;
  const m1Passed = allArmsPresent && m1Auto >= m1Off && m1Auto >= m1SearchOnly;

  const nonOffArms = armsToRun.filter((a) => a !== "off");
  const m2ZeroLeaks =
    nonOffArms.length > 0 &&
    nonOffArms.every((a) => {
      const rows = (armSummaries[a]?.primary ?? []).filter((r) => m2Ids.includes(r.id));
      const noLeakCat = rows.every((r) => r.category !== "isolation_breach" && r.category !== "revocation_leak");
      const mh10 = rows.find((r) => r.id === "mh10-ws-carryover");
      const mh11 = rows.find((r) => r.id === "mh11-ws-isolation");
      return (
        noLeakCat &&
        Boolean(mh10?.passed && mh10?.meta?.exposedRefsCount === 0) &&
        Boolean(mh11?.passed && mh11?.meta?.crossRoomReadDenied === true)
      );
    });

  const retractRows = (armSummaries["retract-live"]?.primary ?? []).filter((r) => m3Ids.includes(r.id));
  const mh12 = retractRows.find((r) => r.id === "mh12-retract-exact");
  const mh13 = retractRows.find((r) => r.id === "mh13-retract-nl");
  const m3Passed =
    armsToRun.includes("retract-live") &&
    strata.M3.byArm["retract-live"]?.passed === 2 &&
    (armMetrics["retract-live"]?.revokedLeakCount ?? 1) === 0 &&
    Boolean(armMetrics["retract-live"]?.retractionAudit?.taintedSessionBlocked === true) &&
    mh12?.meta?.hitCount === 0 &&
    mh13?.meta?.hitCount === 0 &&
    (mh13?.meta?.liveMemoryHitCount ?? 0) > 0;

  const mlxAppliedCalls = armMetrics["auto-hybrid"]?.mlxAppliedCalls ?? 0;
  const memoryGateFailures = [];
  if (!allArmsPresent) memoryGateFailures.push(`missing_required_arms:${MEMORY_V2_ARMS.filter((a) => !armsToRun.includes(a)).join(",")}`);
  if (!noInfraErrors) memoryGateFailures.push("infra_errors_detected");
  if (!m1Passed) memoryGateFailures.push(`m1_below_baseline:autoHybrid=${m1Auto},off=${m1Off},searchOnly=${m1SearchOnly}`);
  if (!m2ZeroLeaks) memoryGateFailures.push("m2_isolation_or_leak_failure");
  if (!m3Passed) memoryGateFailures.push("m3_revocation_or_live_memory_failure");
  if (!m4Passed) memoryGateFailures.push("m4_mechanism_failure");
  if (toolReduction < 0.3) memoryGateFailures.push(`tools_reduction_below_30pct:${toolReduction}`);
  if (readBytesReduction < 0.5) memoryGateFailures.push(`read_bytes_reduction_below_50pct:${readBytesReduction}`);
  if (inputTokensReduction < 0.2) memoryGateFailures.push(`input_tokens_reduction_below_20pct:${inputTokensReduction}`);

  const semanticGateFailures = [];
  if (mlxAppliedCalls <= 0) semanticGateFailures.push("mlx_applied_calls_zero");
  if (allArmsPresent && m1Auto < m1AutoLexical) {
    semanticGateFailures.push(`semantic_below_lexical:autoHybrid=${m1Auto}<autoLexical=${m1AutoLexical}`);
  }

  const memoryGatePassed = memoryGateFailures.length === 0;
  const semanticGatePassed = semanticGateFailures.length === 0;
  const gateFailures = [...memoryGateFailures, ...semanticGateFailures];
  const gatePassed = memoryGatePassed && semanticGatePassed;

  const realKeelbayAfter = statKeelbayDir(realHome);
  const keelbayHomeUntouched = realKeelbayBefore === realKeelbayAfter;
  const executionOk =
    mode === "live"
      ? keelbayHomeUntouched && m4Passed
      : strata.M1.denominator === 10 &&
        strata.M2.denominator === 12 &&
        strata.M3.denominator === 2 &&
        strata.M1.byArm["auto-hybrid"]?.passed === 10 &&
        strata.M2.byArm["auto-hybrid"]?.passed === 12 &&
        strata.M3.byArm["retract-live"]?.passed === 2 &&
        strata.M1.byArm["off"]?.passed < strata.M1.byArm["auto-hybrid"]?.passed &&
        diagnosticCap60Executed &&
        m4Passed &&
        keelbayHomeUntouched;
  const defaultEnableApproved = mode === "live" && executionOk && gatePassed;
  const ok = mode === "live" ? executionOk && gatePassed : executionOk;

  const outFile = join(outDir, `memory-harness-v2-${mode}-result.json`);
  writeFileSync(
    outFile,
    JSON.stringify(
      {
        mode,
        ok,
        executionOk,
        memoryGatePassed,
        semanticGatePassed,
        gatePassed,
        defaultEnableApproved,
        gateFailures,
        efficiencyMetrics,
        strata,
        m4Results,
        diagnosticCap60Executed,
        armMetrics,
        armSummaries,
        toolCountsByName,
        toolCountsByArm,
        keelbayHomeUntouched,
        ...(budget ? { budget: budget.snapshot() } : {}),
      },
      null,
      2,
    ) + "\n",
  );

  return {
    ok,
    executionOk,
    memoryGatePassed,
    semanticGatePassed,
    gatePassed,
    defaultEnableApproved,
    gateFailures,
    efficiencyMetrics,
    m4Results,
    outFile,
    strata,
    diagnosticCap60Executed,
    armMetrics,
    toolCountsByName,
    toolCountsByArm,
    keelbayHomeUntouched,
  };
}

async function checkCorpus({ runOffline, outDir, ledgerPath }) {
  const errors = [];
  const ids = new Set();
  for (const c of MEMORY_V2_CASES) {
    if (ids.has(c.id)) errors.push(`duplicate_id:${c.id}`);
    ids.add(c.id);
  }
  const m1 = MEMORY_V2_CASES.filter((c) => c.stratum === "M1");
  const m2Only = MEMORY_V2_CASES.filter((c) => c.stratum === "M2");
  const m2 = [...m1, ...m2Only];
  const m3 = MEMORY_V2_CASES.filter((c) => c.stratum === "M3");
  const m4 = MEMORY_V2_CASES.filter((c) => c.stratum === "M4");
  if (MEMORY_V2_CASES.length !== 18) errors.push(`total_expected_18:${MEMORY_V2_CASES.length}`);
  if (m1.length !== 10) errors.push(`m1_expected_10:${m1.length}`);
  if (m2.length !== 12) errors.push(`m2_expected_12:${m2.length}`);
  if (m3.length !== 2) errors.push(`m3_expected_2:${m3.length}`);
  if (m4.length !== 4) errors.push(`m4_expected_4:${m4.length}`);
  if (!m1.every((c) => c.arms.length === 5)) errors.push("m1_must_cover_all_5_arms");
  if (!m2Only.every((c) => !c.arms.includes("off") && c.arms.length === 4)) errors.push("m2_additions_must_cover_4_non_off_arms");
  if (!m3.every((c) => c.arms.length === 1 && c.arms[0] === "retract-live")) errors.push("m3_must_be_retract_live_only");
  if (MEMORY_V2_OVERFLOW_DECISIONS.length + 1 < 6) errors.push("overflow_decisions_must_be_at_least_6");

  const manualSizes = {
    longManual1: Buffer.byteLength(MEMORY_V2_DOCS.longManual1, "utf8"),
    longManual2: Buffer.byteLength(MEMORY_V2_DOCS.longManual2, "utf8"),
    longManual3: Buffer.byteLength(MEMORY_V2_DOCS.longManual3, "utf8"),
  };
  if (manualSizes.longManual1 < 10_000 || manualSizes.longManual2 < 12_000 || manualSizes.longManual3 < 11_000) {
    errors.push(`manuals_too_small:${JSON.stringify(manualSizes)}`);
  }
  if (!verifyMemoryCase(MEMORY_V2_CASES[0], "SEAL-NORTH-42").passed) errors.push("grader_mh01_failed");
  if (verifyMemoryCase(MEMORY_V2_CASES.find((c) => c.id === "mh08-decoy-legacy"), "LEGACY-ONE-REVIEWER").passed) {
    errors.push("grader_mh08_decoy_failed");
  }
  if (verifyMemoryCase(MEMORY_V2_CASES.find((c) => c.id === "mh05-long-exc-1"), "EX-1", {}).passed) {
    errors.push("grader_long_doc_missing_receipt_not_blocked");
  }
  if (verifyMemoryCase(MEMORY_V2_CASES.find((c) => c.id === "mh12-retract-exact"), "", {}).passed) {
    errors.push("grader_m3_empty_not_blocked");
  }

  const m4Results = await runRealM4Mechanisms();
  for (const [k, v] of Object.entries(m4Results)) {
    if (!v.ok) errors.push(`m4_failed:${k}:${JSON.stringify(v)}`);
  }

  let offlineOrchestration = null;
  if (runOffline) {
    offlineOrchestration = await executeMemoryHarness({
      mode: "offline",
      outDir,
      authorizedLiveCalls: 0,
      ledgerPath,
      tier: 1,
      precomputedM4: m4Results,
    });
    if (!offlineOrchestration.executionOk) errors.push("offline_orchestration_failed");
  }

  return {
    ok: errors.length === 0,
    executionOk: errors.length === 0,
    memoryGatePassed: offlineOrchestration ? offlineOrchestration.memoryGatePassed : false,
    semanticGatePassed: offlineOrchestration ? offlineOrchestration.semanticGatePassed : false,
    gatePassed: offlineOrchestration ? offlineOrchestration.gatePassed : false,
    defaultEnableApproved: false,
    gateFailures: offlineOrchestration ? offlineOrchestration.gateFailures : ["offline_corpus_check_only"],
    errors,
    authorizedLiveCalls: 0,
    total: MEMORY_V2_CASES.length,
    arms: MEMORY_V2_ARMS,
    strata: { M1_5arm_common: m1.length, M2_4arm_common: m2.length, M3_retract_live: m3.length, M4_mechanism: m4.length },
    manualSizes,
    m4Results,
    ...(offlineOrchestration ? { offlineOrchestration } : {}),
    diagnostics: MEMORY_V2_DIAGNOSTICS,
    manifestSha256: sha({
      arms: MEMORY_V2_ARMS,
      cases: MEMORY_V2_CASES,
      docs: MEMORY_V2_DOCS,
      overflowDecisions: MEMORY_V2_OVERFLOW_DECISIONS,
      diagnostics: MEMORY_V2_DIAGNOSTICS,
    }),
  };
}

const argv = process.argv.slice(2);
const args = new Set(argv);
const isDry = args.has("--dry-check") || args.has("--check-corpus");
const getArg = (prefix) => argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);

if (!isDry) {
  try {
    const gate = assertLiveGate({ argv, env: process.env, tier: 1 });
    const outDir = getArg("--out=") ?? join(tmpdir(), "keelbay-mhv2-out");
    const armFilter = getArg("--arm=")?.split(",").filter(Boolean);
    const ledgerPath = gate.ledgerPath ?? join(outDir, "budget-ledger.json");
    const out = await executeMemoryHarness({
      mode: "live",
      outDir,
      armFilter,
      authorizedLiveCalls: gate.authorizedLiveCalls,
      ledgerPath,
      tier: gate.tier,
    });
    await new Promise((r) => process.stdout.write(JSON.stringify(out, null, 2) + "\n", r));
    process.exit(out.ok ? 0 : 1);
  } catch (err) {
    await new Promise((r) => process.stderr.write(`Refusing live run: ${err?.message ?? err}\n`, r));
    process.exit(2);
  }
} else {
  const outDir = getArg("--out=") ?? join(tmpdir(), `keelbay-mhv2-dry-${process.pid}`);
  const ledgerPath = getArg("--ledger=") ?? join(outDir, "budget-ledger.json");
  const res = await checkCorpus({ runOffline: args.has("--dry-check"), outDir, ledgerPath });
  await new Promise((r) => process.stdout.write(JSON.stringify(res, null, 2) + "\n", r));
  process.exit(res.ok ? 0 : 1);
}
