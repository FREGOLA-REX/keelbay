// Exercise history cursors, source reads, attribution and replay using the production runtime.
import { put } from "@keelbay/core";
import { expect, it, vi } from "vitest";
import { storeArtifact } from "../artifacts.js";
import { fingerprint } from "../modules/catalog.js";
import { messageKey } from "../modules/history-contract.js";
import { serializeWithMcpBudget } from "../../../mcp/src/server.js";
import { controls } from "../modules/learning/calibration-library.js";
import { assess } from "../modules/learning/diagnosis.js";
import { agreementNeeded, canonicalWorkRoot, wilson } from "../modules/learning/gain-gate.js";
import { activeWatermarkKeys, type CaptureWatermark } from "../modules/learning/memory-capture.js";
import { defaultModelBindings } from "../modules/learning/model-roles.js";
import { encodePractice } from "../modules/learning/practice.js";
import { rankOriginals } from "../modules/original-search.js";
import { parseRankedWindowCursor } from "../modules/search-progress.js";
import type { Registry } from "../modules/learning/registry.js";
import {
  builder,
  call,
  configure,
  decide,
  def,
  grant,
  lead,
  overview,
  restart,
  reviewer,
  roomId,
  rt,
  teamProposal,
  evaluate,
  runJob,
} from "../../__tests__/fixtures/learning.js";

function reg() {
  return rt.modules.service<Registry>("learning")!;
}

async function waitForJob(key: string, target: string[] = ["finished", "failed", "cancelled"], maxTries = 120) {
  for (let i = 0; i < maxTries; i++) {
    const j = reg().runtime.byKey(key);
    if (j && target.includes(j.state)) return j;
    await new Promise((r) => setTimeout(r, 5));
  }
  return reg().runtime.byKey(key);
}

async function postFile(text: string, name: string, idx: number) {
  const art = storeArtifact(rt, {
    conversationId: roomId,
    content: Buffer.from(text, "utf8"),
    name,
    mime: "text/plain",
  });
  return (
    await rt.bus.send({
      conversationId: roomId,
      target: { kind: "room", id: roomId },
      senderId: "user",
      text: `Attached file ${name}`,
      artifactIds: [art.id],
      idempotencyKey: `p1-file-${idx}-${name}`,
    })
  ).message;
}

it("ranked_window advances across multiple windows without looping, literal rejects 5-part cursor, envelope fits 16 KiB", async () => {
  expect(parseRankedWindowCursor(undefined)).toEqual({ slotOffset: 0, rankIndex: 0 });
  const hash = "a".repeat(32);
  expect(parseRankedWindowCursor(`tok.10.0.0.${hash}`)).toMatchObject({ slotOffset: 10, rankIndex: 0, windowHash: hash });

  const docs = [
    { key: "b-doc", value: "b", text: "quarterly settlement rule alpha 42" },
    { key: "a-doc", value: "a", text: "quarterly settlement rule alpha 42" },
  ];
  const tieRes = rankOriginals(docs, "settlement rule", undefined, undefined) as { results: { key: string }[] };
  expect(tieRes.results.map((r) => r.key)).toEqual(["a-doc", "b-doc"]);

  // Post 6 real attachments, paginate with ranked: true and small limit so multiple windows execute cleanly.
  for (let i = 0; i < 6; i++) {
    await postFile(
      `quarterly reconciliation token RKWIN ${i} ` + "财务审计与对账明细长文本。\n".repeat(45),
      `rk-${i}.txt`,
      i,
    );
  }
  const seen = new Set<string>();
  const cursorsSeen = new Set<string>();
  let cursor: string | undefined;
  let sawFivePart = false;
  let pages = 0;
  do {
    const page = (await call("search", {
      query: "quarterly reconciliation RKWIN",
      field: "attachmentText",
      ranked: true,
      roomId,
      limit: 2,
      ...(cursor ? { cursor } : {}),
    })) as any;
    const wire = serializeWithMcpBudget("keelbay_search", page);
    expect(Buffer.byteLength(wire, "utf8")).toBeLessThanOrEqual(16 * 1024);
    for (const m of page.matches) {
      expect(seen.has(m.messageId)).toBe(false);
      seen.add(m.messageId);
    }
    if (page.nextCursor) {
      expect(cursorsSeen.has(page.nextCursor)).toBe(false);
      cursorsSeen.add(page.nextCursor);
      if (page.nextCursor.split(".").length === 5) sawFivePart = true;
    }
    cursor = page.nextCursor ?? undefined;
    pages++;
  } while (cursor && pages < 12);
  expect(seen.size).toBe(6);
  expect(pages).toBeGreaterThanOrEqual(3);
  expect(pages).toBeLessThan(12);
  void sawFivePart;

  // Literal mode MUST strictly reject a 5-part cursor.
  const fake5 = `${"b".repeat(64)}.2.0.0.${"c".repeat(32)}`;
  await expect(
    call("search", { query: "RKWIN", substring: true, field: "attachmentText", roomId, cursor: fake5 }),
  ).rejects.toThrow("stale_cursor");
});

it("422 incomplete_original on summary/partial Skill, individual_assets recordSupply, session keelbay_read, excludes filtered, 5-stage attribution", async () => {
  await configure({ enabled: ["memory", "individual", "team"] });
  const uniqueExcludeToken = "EXCLUDE_ONLY_TOKEN_Z991";
  const longExcludes =
    `Do NOT apply when caller explicitly requests in-place mutation or ${uniqueExcludeToken} legacy streaming mode. ` +
    "禁止在调用方明确要求原地修改、自定义异常类型、或严格保留旧协议输出时强行套用本技能。";
  const refs = Array.from({ length: 12 }, (_, i) => ({
    title: `reference-section-${i + 1}`,
    body: `规范细则 ${i + 1}: ` + "验证输入边界、保持不可变快照、输出完整引证与错误码。".repeat(22),
  }));
  const skillMethod = {
    kind: "skill" as const,
    instructions: "Follow every domain rule and verify all references before replying.",
    applies: "Whenever auditing structured ledgers or immutable snapshot contracts in TypeScript/ESM.",
    excludes: longExcludes,
    rules: [{ id: "immutable-out", principle: "Return frozen copies.", except: "In-place request.", verify: "isFrozen", stop: "Done." }],
    references: refs,
  };
  const encoded = encodePractice(rt.modules, skillMethod, [builder]);
  expect(Buffer.byteLength(encoded, "utf8")).toBeGreaterThan(18_000);
  const g = await grant(await def("Ledger audit rule source"), builder);
  const created = await call("individual_propose", {
    topic: "ledger-audit-skill",
    grants: [g],
    scope: { kind: "room", id: roomId },
    method: skillMethod,
  });
  await decide(created.id, "adopt");

  // Lookup lexical AND ranked MUST NOT match text living exclusively inside `excludes`.
  const lexExclude = await call("individual_assets", { roomId, query: uniqueExcludeToken }, builder);
  expect(lexExclude.entries).toHaveLength(0);
  const rankedExclude = await call("individual_assets", { roomId, query: uniqueExcludeToken, ranked: true }, builder);
  expect(rankedExclude.entries).toHaveLength(0);

  // Automatic summary supply via `work_get` mounts `[requiredOriginal]` contract.
  const w = await call("work_start", {
    roomId,
    assignee: builder,
    objective: "Perform ledger audit structured snapshot check",
    requiredItems: ["report"],
    effect: "local",
    idempotencyKey: "skill-gate-w1",
  });
  const step = (await call("work_get", { workId: w.workId }, builder)).steps[0];
  const sup = step.resources.find((r: any) => r.version === created.id);
  expect(JSON.parse(sup.content).excludes).toBe(longExcludes);

  // Submitting before reading full Skill MUST fail with 422 `incomplete_original`.
  await expect(
    call(
      "work_submit",
      {
        workId: w.workId,
        attemptId: w.attemptId,
        items: [{ name: "report", text: "Premature report." }],
        usedResources: [created.id],
        idempotencyKey: "skill-sub-premature",
      },
      builder,
    ),
  ).rejects.toThrow("incomplete_original");

  // Read page 0 via session-level `keelbay_read` (no `x-keelbay-turn`, explicit `workId`+`attemptId`).
  const p0 = (await rt.modules.call(builder, "keelbay_read", {
    ref: "skill:" + created.id,
    offset: 0,
    roomId,
    workId: w.workId,
    attemptId: w.attemptId,
  })) as any;
  expect(p0.coverage).toBe("partial");
  expect(p0.nextOffset).toBeGreaterThan(0);

  // Still partial -> `work_submit` MUST still fail with `incomplete_original`.
  await expect(
    call(
      "work_submit",
      {
        workId: w.workId,
        attemptId: w.attemptId,
        items: [{ name: "report", text: "Partial report." }],
        usedResources: [created.id],
        idempotencyKey: "skill-sub-partial",
      },
      builder,
    ),
  ).rejects.toThrow("incomplete_original");

  // Bogus `origin.assignment` MUST fail-closed (never fall back to session scope).
  expect(() =>
    rt.modules.call(builder, "keelbay_read", { ref: "skill:" + created.id, offset: 0 }, undefined, {
      id: "turn-bogus",
      assignment: "att_nonexistent_xyz",
    }),
  ).toThrow("unavailable");

  // Complete remaining pages via `keelbay_individual_assets` (`recordSupply` deduplicates identical requiredOriginal).
  let nextOff: number | null = p0.nextOffset;
  let lastCov = p0.coverage;
  while (nextOff !== null) {
    const res = (await rt.modules.call(builder, "keelbay_individual_assets", {
      workId: w.workId,
      attemptId: w.attemptId,
      query: "",
      version: created.id,
      offset: nextOff,
    })) as any;
    expect(res.entries[0].skillPage.ref).toBe("skill:" + created.id);
    lastCov = res.entries[0].skillPage.coverage;
    nextOff = res.nextOffset;
  }
  expect(lastCov).toBe("complete");

  // Now submitting with `consumption.resources: [created.id]` SUCCEEDS!
  await call(
    "work_submit",
    {
      workId: w.workId,
      attemptId: w.attemptId,
      items: [{ name: "report", text: "Complete verified report." }],
      usedResources: [created.id],
      idempotencyKey: "skill-sub-complete",
    },
    builder,
  );

  // Verify 5-stage `skillAttribution` wired into `keelbay_work_evidence` AND `learningTrace`.
  const ev = (await call("work_evidence", { workId: w.workId })) as any;
  const attEv = ev.attempts.find((a: any) => a.id === w.attemptId);
  const attrRow = attEv.attribution.find((x: any) => x.version === created.id);
  expect(attrRow).toMatchObject({
    version: created.id,
    recommended: true,
    supplied: true,
    readComplete: true,
    declared: true,
    followed: false,
  });
});

it("model cannot self-promote verificationResult or suppress owner confirmation; fake ruleId/span blocked", async () => {
  const rec = { ref: "S1", phase: "attempt-1/output/report", version: "v1", text: "Output omitted checksum header." };
  const parser = assess([rec]);
  // Model attempting to inject `verificationResult` MUST be rejected by strict schema!
  expect(() =>
    parser.parse(
      JSON.stringify({
        hard: 2, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: "hdr",
        finding: "Missing header",
        first: { ref: "S1", phase: rec.phase, quote: "omitted checksum" },
        counterevidence: [],
        ruleAttribution: [
          {
            versionId: "v-1",
            ruleId: "r1",
            evidenceRef: "S1",
            evidenceSpan: "omitted checksum",
            observedBehavior: "Missing",
            behaviorStatus: "violated_rule",
            verificationResult: "owner_confirmed",
          },
        ],
      }),
    ),
  ).toThrow();

  // Valid payload without `verificationResult` parses cleanly.
  const okParsed = parser.parse(
    JSON.stringify({
      hard: 2, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: "hdr",
      finding: "Missing header",
      first: { ref: "S1", phase: rec.phase, quote: "omitted checksum" },
      counterevidence: [],
      ruleAttribution: [
        {
          versionId: "v-1",
          ruleId: "r1",
          evidenceRef: "S1",
          evidenceSpan: "omitted checksum",
          observedBehavior: "Missing",
          behaviorStatus: "violated_rule",
        },
      ],
    }),
  );
  expect(okParsed.decision.ruleAttribution?.[0]).not.toHaveProperty("verificationResult");
});

it("pre-send paused cancellations stay runnable across repeated pauses", async () => {
  const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
  await configure({ enabled: ["individual"], models: { bindings, dailyCalls: 100, perRoot: 20, timeoutSeconds: 60 } });
  const jobs = rt.store.records<any>("learning.jobs");
  rt.store.command(rt.bus, (tx) => {
    for (let i = 0; i < 4; i++) {
      const reason = ["paused", "evolution_paused", "policy_changed", "owner"][i]!;
      put(tx, jobs, `pj-${i}`, {
        id: `pj-${i}`, mode: "individual", purpose: "replay_execution", refs: ["replay/v1", "t", "0"],
        steps: 1, cursor: 0, provider: "isolated-model", account: "native", startEpoch: 1,
        createdAt: `2026-12-20T00:0${i}:00Z`, state: "cancelled", reason,
        model: { role: "replay_execution", key: "k-pause", route: bindings.replay_execution!, refs: ["replay/v1", "t", "0"], root: "r", revision: 1, inputHash: "h", authorization: "a", charge: "not_sent" },
      });
    }
  });
  const status = reg().runtime.stepStatus("k-pause", true);
  expect(status.stepStatus).toBe("runnable");
  expect(status.retryable).toBe(true);
});

it("failed+cancelled watermarks recover or quarantine cleanly and owner retry/dismiss tool clears quarantine", async () => {
  const wm: CaptureWatermark = {
    id: "conv:r:s:", sourceKind: "conversation", source: "r", recipient: builder,
    seenKeys: ["s"], pendingKeys: ["p"], dispatchedKeys: { j: ["d"] }, needsOwnerRetryKeys: ["u"], updatedAt: Date.now(),
  };
  expect([...activeWatermarkKeys(wm)].sort()).toEqual(["d", "p", "s", "u"]);

  const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
  await configure({
    enabled: ["memory"], autoCapture: true, backfill: "on", maintenance: "off",
    models: { bindings, dailyCalls: 100, perRoot: 20, timeoutSeconds: 60 },
  });
  const preMsg = await def("Live unrevoked message for rollback test");
  const realGrant = await grant(preMsg, builder);
  const keyPreFail = messageKey(preMsg);
  const wmStore = rt.store.records<CaptureWatermark>("memory.watermarks");
  const jobsStore = rt.store.records<any>("learning.jobs");
  const wmId = "conv:" + roomId + ":" + builder + ":";
  rt.store.command(rt.bus, (tx) => {
    const baseModel = { mode: "memory", role: "memory_backfill", refs: [realGrant], root: "r", route: bindings.memory_backfill!, revision: 1, inputHash: "h", authorization: "a" };
    put(tx, jobsStore, "j-fail-pre", {
      id: "j-fail-pre", mode: "memory", purpose: "memory_backfill", refs: [realGrant], steps: 1, cursor: 0,
      provider: "isolated-model", account: "native", startEpoch: 1, createdAt: new Date().toISOString(),
      state: "failed", reason: "model_unavailable", model: { ...baseModel, key: "kf1", charge: "not_sent" },
    });
    put(tx, jobsStore, "j-fail-post", {
      id: "j-fail-post", mode: "memory", purpose: "memory_backfill", refs: [realGrant], steps: 1, cursor: 0,
      provider: "isolated-model", account: "native", startEpoch: 1, createdAt: new Date().toISOString(),
      state: "failed", reason: "model_timeout", model: { ...baseModel, key: "kf2", accountHash: "acct", charge: "unknown" },
    });
    put(tx, wmStore, wmId, {
      id: wmId, sourceKind: "conversation", source: roomId, recipient: builder,
      seenKeys: [], pendingKeys: [], updatedAt: 0,
      dispatchedKeys: { "j-fail-pre": [keyPreFail], "j-fail-post": ["key-post-fail"] },
    });
  });
  const autoCapture = rt.modules.service<any>("memory")!.autoCapture;
  autoCapture.reconcileDispatchedWatermarks();
  expect(wmStore.get(wmId)!.pendingKeys).toContain(keyPreFail);
  expect(wmStore.get(wmId)!.needsOwnerRetryKeys).toContain("key-post-fail");

  const ov = await overview();
  expect(ov.memoryOwnerRetry.some((r: any) => r.watermarkId === wmId && r.keys.includes("key-post-fail"))).toBe(true);
  await call("memory_retry_watermark", { watermarkId: wmId, action: "retry" });
  expect(wmStore.get(wmId)!.pendingKeys).toContain("key-post-fail");
  expect(wmStore.get(wmId)!.needsOwnerRetryKeys).toBeUndefined();
});

it("actor-filtered timestamp cohort selection, unleased excluded, single-sided & initial unknown hard-block", async () => {
  const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
  await configure({ enabled: ["memory", "individual", "team"], models: { bindings, dailyCalls: 100, perRoot: 20, timeoutSeconds: 60 } });
  const r = reg();
  rt.store.command(rt.bus, (tx) => {
    const cB = r.curator.regression.enrollCase(tx, { root: "rb", family: "f", actor: builder, roomId, source: "open_defect", task: "tb", ruleVersion: "v1" })!;
    const cL = r.curator.regression.enrollCase(tx, { root: "rl", family: "f", actor: lead, roomId, source: "open_defect", task: "tl", ruleVersion: "v1" })!;
    // Insert newer timestamp for builder BEFORE older timestamp for lead so Map order !== timestamp order!
    r.curator.regression.recordRun(tx, { ticketId: "t-builder-new", versionId: "v1", case: cB.id, family: "f", arm: "parent", repeat: 1, hard: 1, soft: 0, forbidden: {}, at: "2026-12-20T12:00:00Z" });
    r.curator.regression.recordRun(tx, { ticketId: "t-lead-old", versionId: "v2", case: cL.id, family: "f", arm: "parent", repeat: 1, hard: 1, soft: 0, forbidden: {}, at: "2026-12-19T12:00:00Z" });
  });
  const repBuilder = r.curator.regression.gainReport({ actor: builder });
  expect(repBuilder.scope.ticketId).toBe("t-builder-new");
  const repLead = r.curator.regression.gainReport({ actor: lead });
  expect(repLead.scope.ticketId).toBe("t-lead-old");

  // Unleased queued-cancelled jobs MUST be excluded from armCost()!
  const replay = r.curator.replay as any;
  const plan = [{ index: 0, control: "base", choice: "base" }, { index: 0, control: "base", choice: "candidate" }];
  const baseKey = fingerprint(["replay/v1", "t-cost2", plan[0]]);
  const rows = rt.store.records<any>("curator.replay");
  const jobs = rt.store.records<any>("learning.jobs");
  const today = new Date().toISOString().slice(0, 10);
  rt.store.command(rt.bus, (tx) => {
    put(tx, rows, baseKey, { answer: { result: "ok", basis: "b" }, durationMs: 800, tokens: 80 });
    put(tx, jobs, "u-unleased", {
      id: "u-unleased", mode: "individual", purpose: "replay_execution", refs: ["replay/v1", "t-cost2", "0"],
      cursor: 0, steps: 1, startEpoch: 1, provider: "isolated-model", account: "native", createdAt: "2026-12-20T00:00:00Z",
      state: "cancelled", reason: "paused",
      model: { mode: "individual", role: "replay_execution", refs: ["replay/v1", "t-cost2", "0"], key: baseKey, root: "r0", route: bindings.replay_execution!, revision: 1, inputHash: "h", authorization: "a", charge: "unknown" },
    });
    put(tx, jobs, "u-leased", {
      id: "u-leased", mode: "individual", purpose: "replay_execution", refs: ["replay/v1", "t-cost2", "0"],
      cursor: 1, steps: 1, startEpoch: 1, provider: "isolated-model", account: "native", createdAt: "2026-12-20T00:01:00Z",
      state: "finished",
      model: { mode: "individual", role: "replay_execution", refs: ["replay/v1", "t-cost2", "0"], key: baseKey, root: "r0", route: bindings.replay_execution!, revision: 1, inputHash: "h", authorization: "a", lease: { id: "l-1", day: today, until: Date.now() + 60_000 }, charge: "recorded", receipt: { provider: "antigravity", model: bindings.replay_execution!.model, effort: "high", session: "s1", outputHash: "o", durationMs: 800, usage: { input: 80, output: 0 } } },
    });
  });
  const bc = replay.armCost(plan, "t-cost2", 0, "base", "base");
  expect(bc.unknownChargeCount).toBe(0);
  expect(bc.calls).toBe(1);
});

it("real study->review->replay->adopt writes curator.admissions, realAA 9->10 zero deactivation, aggregate trainCount>=2, realAA=10+1 differ waiting->wake, legacy disclosureScope blocked", async () => {
  const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
  await configure({
    enabled: ["memory", "individual", "team"],
    autoCapture: true,
    dailySteps: 600,
    idleSeconds: 90,
    paused: false,
    models: { bindings, dailyCalls: 500, perRoot: 100, timeoutSeconds: 60 },
  });

  // Dynamic `agreementNeeded` check at realAA = 10: 0 differ -> 3, 1 differ -> 4!
  const w0 = wilson(0, 10)[1];
  const w1 = wilson(1, 10)[1];
  expect(agreementNeeded(w0, 3)).toBe(3);
  expect(agreementNeeded(w1, 3)).toBeNull();
  expect(agreementNeeded(w1, 4)).toBe(4);

  let seq = 0;
  let assessHard = 2; // urgent opensAtOnce=true when >=2
  let assessProc = 0;
  let assessMech = "missing-checksum-header";
  (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
    authorize("acct_ag");
    const session = `s_p1r_${++seq}`;
    if (prompt.includes("Classify whether the latest user message is feedback")) {
      return { ...route, session, turn: "t1", text: JSON.stringify({ kind: "none", reason: "manual assess test" }), usage: { input: 10, output: 5 } };
    }
    if (prompt.includes("Answer the following work request")) {
      const payload = JSON.parse(prompt.split("\n").at(-1)!);
      const ctrl = controls.find((c) => c.task === payload.task)!;
      return { ...route, session, turn: "t1", text: JSON.stringify({ result: ctrl.result, basis: ctrl.good }), usage: { input: 20, output: 10 } };
    }
    if (prompt.includes("Audit a completed task")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((r: any) => r.phase.includes("/output/"))!;
      return {
        ...route, session, turn: "t1",
        text: JSON.stringify({
          hard: assessHard, align: 0, eff: 0, proc: assessProc, cause: "practice", mechanism: assessMech,
          finding: "Deliverable issue.", first: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 24) },
          counterevidence: [],
        }),
        usage: { input: 50, output: 20 },
      };
    }
    if (prompt.includes("Independently reconstruct what happened")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((r: any) => r.phase.includes("/output/"))!;
      return {
        ...route, session, turn: "t1",
        text: JSON.stringify({
          outcome: "propose", title: "checksum-header-playbook", change: "local",
          alternatives: [
            { explanation: "Missing checklist", test: "Re-run with checklist", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 24) } },
            { explanation: "One-off omission", test: "Check recurrence", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 24) } },
          ],
          why: "Include checksum header.", predicts: "Includes checksum.", boundary: "Ledger exports.",
          method: {
            kind: "playbook",
            instructions: "Always include SHA-256 checksum header in ledger exports.",
            applies: "Ledger exports", excludes: "Casual notes",
            rules: [{ id: "checksum-hdr", principle: "Add checksum header", except: "None", verify: "Header present", stop: "Done" }],
          },
        }),
        usage: { input: 60, output: 30 },
      };
    }
    if (prompt.includes("Check this proposal against the actual evidence")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((r: any) => r.phase.includes("/output/"))!;
      return {
        ...route, session, turn: "t1",
        text: JSON.stringify({
          decision: "pass", reason: "Supported and scoped.",
          support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 24) },
          unrelated: false, permissionRisk: false, unsupported: false,
        }),
        usage: { input: 40, output: 20 },
      };
    }
    if (prompt.includes("Reply with exactly {\"result\":")) {
      const payload = JSON.parse(prompt.split("\n").at(-1)!);
      const hasMethod = Boolean(payload.method);
      return {
        ...route, session, turn: "t1",
        text: JSON.stringify({ result: hasMethod ? "OK-WITH-CHECKSUM" : "OK-PLAIN", basis: hasMethod ? "Included SHA-256 checksum header." : "No checksum header." }),
        usage: { input: 40, output: 15 },
      };
    }
    // Blind pair judge (calibration & replay)
    const pair = JSON.parse(prompt.split("\n").at(-1)!);
    const ctrl = controls.find((c) => c.task === pair.task);
    if (ctrl) {
      const aGood = pair.A.result === ctrl.result && (pair.A.basis === ctrl.good || (ctrl.equal && pair.A.basis === ctrl.other.basis));
      const bGood = pair.B.result === ctrl.result && (pair.B.basis === ctrl.good || (ctrl.equal && pair.B.basis === ctrl.other.basis));
      return { ...route, session, turn: "t1", text: JSON.stringify({ winner: aGood === bGood ? "tie" : aGood ? "A" : "B", basis: "Verified.", quote: pair.task.slice(0, 12) }), usage: { input: 30, output: 10 } };
    }
    const aHas = pair.A?.result === "OK-WITH-CHECKSUM";
    const bHas = pair.B?.result === "OK-WITH-CHECKSUM";
    const winner = prompt.includes("protection") || /clean|status/i.test(pair.task)
      ? "tie"
      : aHas === bHas ? "tie" : aHas ? "A" : "B";
    return { ...route, session, turn: "t1", text: JSON.stringify({ winner, basis: "Checked.", quote: pair.task.slice(0, 12) }), usage: { input: 30, output: 10 } };
  };
  reg().runtime.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });

  for (let i = 0; i < controls.length * 8; i++) {
    const req = reg().curator.calibration.nextPendingRequest();
    if (!req) break;
    const prev = reg().runtime.preview(req);
    rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, req, prev.preview, true));
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    await waitForJob(req.key, ["finished", "failed"]);
  }
  expect(reg().curator.calibration.report().qualified).toBe(true);

  const activeManifest = reg().curator.calibration.report().manifest;
  const aaWorks: string[] = [];
  for (let i = 0; aaWorks.length < 10 && i < 60; i++) {
    const aw = await call("work_start", { roomId, assignee: builder, objective: `Clean accepted baseline work ${i}`, requiredItems: ["report"], effect: "local", idempotencyKey: `aa-r-${i}` });
    await call("work_submit", { workId: aw.workId, attemptId: aw.attemptId, items: [{ name: "report", text: `Clean deliverable ${i}` }], idempotencyKey: `aa-s-${i}` }, builder);
    if (reg().admission.effectivePool(canonicalWorkRoot(aw.workId)) === "real_calibration") aaWorks.push(aw.workId);
  }
  expect(aaWorks).toHaveLength(10);
  // Start with realAA = 9 (barActive = false).
  rt.store.command(rt.bus, (tx) => {
    for (let i = 0; i < 9; i++) {
      reg().curator.calibration.recordRealReading(tx, {
        kind: "real_aa", id: `aa-${i}/aa`, workId: aaWorks[i]!, manifest: activeManifest,
        shortfall: "sf", shortfallVerdict: "tie", protectionVerdict: "tie", calledFixed: false, calledWorse: false, at: new Date().toISOString(),
      });
    }
  });

  // Prepare 1 clean protection-pool work (enrolled right after the 2 defects finish assessing so
  // background idle tick during defect #2 doesn't prematurely open a 1-defect study).
  let protW: any;
  for (let i = 0; !protW && i < 30; i++) {
    const candW = await call("work_start", { roomId, assignee: builder, objective: `Clean weekly status summary report ${i}`, requiredItems: ["report"], effect: "local", idempotencyKey: `prot-r-1-${i}` });
    await call("work_submit", { workId: candW.workId, attemptId: candW.attemptId, items: [{ name: "report", text: `Clean weekly summary ${i}.` }], idempotencyKey: `prot-s-1-${i}` }, builder);
    if (reg().admission.effectivePool(canonicalWorkRoot(candW.workId)) === "protection") protW = candW;
  }
  expect(protW).toBeTruthy();

  const makeDefect = async (idx: number, tag: string) => {
    const w = await call("work_start", { roomId, assignee: builder, objective: `${tag} export batch ${idx}`, requiredItems: ["export"], effect: "local", idempotencyKey: `dw-${tag}-${idx}` });
    await call("work_submit", { workId: w.workId, attemptId: w.attemptId, items: [{ name: "export", text: `Batch ${tag} ${idx} missing metadata.` }], idempotencyKey: `ds-${tag}-${idx}` }, builder);
    const fb = await grant(await def(`Fix batch ${tag} ${idx}!`), builder);
    const intent = { operation: "assess" as const, trigger: "feedback" as const, workId: w.workId, attemptId: w.attemptId, grants: [fb] };
    const ap = await call("curator_preview", { intent });
    await call("curator_run", { intent, preview: ap.preview, immediate: true });
    rt.modules.lastForeground = Date.now();
    await rt.modules.tick();
    const job = await waitForJob(ap.key, ["finished", "failed"]);
    expect(job?.state).toBe("finished");
    return w;
  };

  // A) Full real `study -> review -> replay -> adopt` path writing `curator.admissions`!
  // Under symmetrized 95% Wilson upper bound (`BA-V2-02`, 0/64 -> 0.0566 > 0.05), `neededUnseen = 2`
  // so a genuine study requires 1 source + 2 independent unseen defects!
  await makeDefect(1, "LedgerHdr");
  await makeDefect(2, "LedgerHdr");
  await makeDefect(3, "LedgerHdr");
  const protWView = await call("work_get", { workId: protW.workId });
  await call("work_accept", { workId: protW.workId, expectedRevision: protWView.revision, selection: protWView.selection, note: "Accepted clean weekly report" });
  rt.store.command(rt.bus, (tx) => {
    reg().curator.regression.enrollCase(tx, { root: canonicalWorkRoot(protW.workId), family: "prot-clean", actor: builder, roomId, sourceWorkId: protW.workId, source: "went_well", task: "Clean weekly status summary report", ruleVersion: "v1" });
  });
  const pStudy = reg().curator.pipeline.advancePipeline(true);
  const studyKey = pStudy.scheduled.find((s) => s.startsWith("study:"))!.slice("study:".length);
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  const sJob = await waitForJob(studyKey, ["finished", "failed"]);
  expect(sJob?.state).toBe("finished");
  const cand = (await overview()).versions.find((v: any) => v.study === studyKey)!;
  expect(cand).toBeTruthy();

  // Advance review + replay + adopt through real production pipeline!
  for (let round = 0; round < 90; round++) {
    const adv = reg().curator.pipeline.advancePipeline(true);
    if (!adv.scheduled.length && !reg().runtime.activeJobs().length) break;
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    const running = reg().runtime.activeJobs().find((j) => j.state === "running");
    if (running) await waitForJob(running.model!.key, ["finished", "failed", "cancelled"]);
  }
  const candAfterReplay = (await overview()).versions.find((v: any) => v.id === cand.id)!;
  expect(candAfterReplay.qualified).toBe(true);
  await decide(cand.id, "adopt");
  expect(reg().admissionSnapshot(cand.id)?.qualified).toBe(true);

  // Flip realAA 9 -> 10 WITH 1 false-better reading (noise = wilson(1,10)[1] => neededUnseen = 4!).
  rt.store.command(rt.bus, (tx) => {
    reg().curator.calibration.recordRealReading(tx, {
      kind: "real_aa", id: "aa-9/aa", workId: aaWorks[9]!, manifest: activeManifest,
      shortfall: "sf", shortfallVerdict: "B", protectionVerdict: "tie", calledFixed: true, calledWorse: false, at: new Date().toISOString(),
    });
  });
  expect(reg().curator.calibration.realCalibration(1).realAA.barActive).toBe(true);
  // Real studied asset adopted before realAA=10 MUST remain usable=true (ZERO silent deactivation) AND flag needsRevalidation!
  expect(reg().usable(reg().version(cand.id)!)).toBe(true);
  expect(reg().needsRevalidation(reg().version(cand.id)!).needed).toBe(true);

  // B) Aggregate mechanism (hard=0, proc=1, NOT opensAtOnce!) -> trainCount MUST be >= 2 (not hardcoded 1)!
  assessHard = 0;
  assessProc = 1;
  assessMech = "aggregate-naming-drift";
  await makeDefect(1, "AggMech");
  await makeDefect(2, "AggMech");
  await makeDefect(3, "AggMech");
  const aggMech = reg().curator.research.ledger.listMechanisms().find((m) => m.canonical === "aggregate-naming-drift")!;
  expect(aggMech).toBeTruthy();
  expect(aggMech.urgent).toBeFalsy();
  reg().curator.pipeline.advancePipeline(true);
  const aggAfter = reg().curator.research.ledger.listMechanisms().find((m) => m.id === aggMech.id)!;
  expect(aggAfter.frozenPartition?.trainSourceKeys.length).toBe(2);
  expect(aggAfter.frozenPartition?.heldOutUnseenKeys.length).toBe(1);

  // C) Urgent mechanism under realAA=10 with 1 differ (neededUnseen = 4): 3 unseen enters waiting_for_evidence, 4th wakes!
  assessHard = 2;
  assessProc = 0;
  assessMech = "urgent-four-unseen";
  await makeDefect(1, "Urg4");
  await makeDefect(2, "Urg4");
  await makeDefect(3, "Urg4");
  await makeDefect(4, "Urg4");
  reg().curator.pipeline.advancePipeline(true);
  const urgWaiting = reg().curator.research.ledger.listMechanisms().find((m) => m.canonical === "urgent-four-unseen")!;
  expect(urgWaiting.status).toBe("waiting_for_evidence");
  expect(urgWaiting.waitingEvidence?.neededUnseen).toBe(4);
  expect(urgWaiting.waitingEvidence?.availableUnseen).toBe(3);

  // Prepare a fresh unspent protection-pool work for the woken study (`prot-r-1` was spent by `LedgerHdr`).
  let protW2: any;
  for (let i = 0; !protW2 && i < 30; i++) {
    const candW = await call("work_start", { roomId, assignee: builder, objective: `Clean monthly compliance digest report ${i}`, requiredItems: ["report"], effect: "local", idempotencyKey: `prot-r-2-${i}` });
    await call("work_submit", { workId: candW.workId, attemptId: candW.attemptId, items: [{ name: "report", text: `Clean monthly digest ${i}.` }], idempotencyKey: `prot-s-2-${i}` }, builder);
    if (reg().admission.effectivePool(canonicalWorkRoot(candW.workId)) === "protection") protW2 = candW;
  }
  expect(protW2).toBeTruthy();
  await makeDefect(5, "Urg4");
  const protW2View = await call("work_get", { workId: protW2.workId });
  await call("work_accept", { workId: protW2.workId, expectedRevision: protW2View.revision, selection: protW2View.selection, note: "Accepted protW2" });
  rt.store.command(rt.bus, (tx) => {
    reg().curator.regression.enrollCase(tx, { root: canonicalWorkRoot(protW2.workId), family: "prot-clean-2", actor: builder, roomId, sourceWorkId: protW2.workId, source: "went_well", task: "Clean monthly compliance digest report", ruleVersion: "v1" });
  });
  const wakePass = reg().curator.pipeline.advancePipeline(true);
  // With controlled protection re-freezing (`revisitingProtection`), `Urg4` may wake
  // immediately upon its 4th unseen defect arriving during `makeDefect(5)` or on `advancePipeline(true)`.
  const wokeKey =
    wakePass.scheduled.find((s) => s.startsWith("study:"))?.slice("study:".length) ??
    reg().runtime
      .jobsMatching((j) => j.model?.role === "learning_study" && j.model.key !== studyKey)
      .at(-1)?.model?.key;
  expect(wokeKey).toBeTruthy();
  const wokeSet = reg().curator.replay.sets.get(reg().runtime.byKey(wokeKey!)!.refs[2]!);
  expect(wokeSet.cases.filter((c) => c.partition === "source")).toHaveLength(1);
  expect(wokeSet.cases.filter((c) => c.partition === "unseen")).toHaveLength(4);
  expect(wokeSet.cases.filter((c) => c.partition === "protection").length).toBeGreaterThanOrEqual(1);

  // Restart, undo, rollback & revocation checks on the real studied asset with curator.admissions snapshot!
  await restart();
  expect(reg().usable(reg().version(cand.id)!)).toBe(true);
  expect(reg().admissionSnapshot(cand.id)?.qualified).toBe(true);
  const candRow = (await overview()).versions.find((v: any) => v.id === cand.id)!;
  await call("asset_decide", {
    assetId: candRow.assetId, version: cand.id, hash: candRow.hash, expectedRevision: candRow.revision,
    action: "undo", reason: "Verify undo with admissionSnapshot",
  });
  expect(reg().status(reg().version(cand.id)!)).toBe("retired");
  expect(reg().usable(reg().version(cand.id)!)).toBe(false);
  const candAfterUndo = (await overview()).versions.find((v: any) => v.id === cand.id)!;
  await call("asset_decide", {
    assetId: candAfterUndo.assetId, version: cand.id, hash: candAfterUndo.hash, expectedRevision: candAfterUndo.revision,
    action: "rollback", reason: "Verify rollback keeps admissionSnapshot alive",
  });
  expect(reg().usable(reg().version(cand.id)!)).toBe(true);
  // Revoking any backing grant MUST immediately deactivate even with `admissionSnapshot`!
  for (const gid of candRow.grants) {
    await call("context_revoke", { grantId: gid });
  }
  expect(reg().supported(reg().version(cand.id)!)).toBe(false);
  expect(reg().usable(reg().version(cand.id)!)).toBe(false);
  // Legacy job missing disclosureScope MUST be conservatively treated as asset_exposure.
  const jobs = rt.store.records<any>("learning.jobs");
  rt.store.command(rt.bus, (tx) => {
    put(tx, jobs, "legacy-no-scope", {
      id: "legacy-no-scope", mode: "individual", purpose: "learning_study", refs: ["x"], steps: 1, cursor: 0,
      provider: "isolated-model", account: "native", startEpoch: 1, createdAt: new Date().toISOString(), state: "finished",
      model: { role: "learning_study", key: "leg-k", route: bindings.learning_study!, refs: ["x"], root: "r", revision: 1, inputHash: "h", authorization: "a", accountHash: "acct", materials: ["mat-legacy-secret"], consumedRefs: ["work:w-leg"] },
    });
  });
  expect(reg().runtime.disclosed("mat-legacy-secret", { excludeTriageOnly: true })).toBe(true);
}, 25_000);

it("5-part rankIndex=0 transition cursor rejects prior-prefix revocation and tampered slotOffset", async () => {
  // Post 35 real attachments in a separate non-member room via `rt.bus.createRoom`, grant each to `builder`,
  // paginate as `builder` (no `roomId`), then revoke grant 0 in `0..slotOffset-1`!
  const otherRoom = rt.bus.createRoom({ id: "room_p1b_revoke", title: "P1B Revoke", createdBy: "user" }).id;
  const msgs: any[] = [];
  const msgGrants: string[] = [];
  for (let i = 0; i < 35; i++) {
    const art = storeArtifact(rt, {
      conversationId: otherRoom,
      content: Buffer.from(`quarterly settlement token RKPRFX ${i} ` + "跨页前缀撤权防篡改测试长文本。".repeat(35), "utf8"),
      name: `rkprfx-${i}.txt`,
      mime: "text/plain",
    });
    const m = (
      await rt.bus.send({
        conversationId: otherRoom,
        target: { kind: "room", id: otherRoom },
        senderId: "user",
        text: `Attached file rkprfx-${i}.txt`,
        artifactIds: [art.id],
        idempotencyKey: `p1b-file-${i}`,
      })
    ).message;
    msgs.push(m);
  }
  const allRefs = new Map<string, string>();
  let refCur: string | undefined;
  do {
    const res = (await call("search", { roomId: otherRoom, query: "", limit: 30, ...(refCur ? { cursor: refCur } : {}) })) as any;
    for (const row of res.matches) if (row.messageId && !allRefs.has(row.messageId)) allRefs.set(row.messageId, row.ref);
    refCur = res.nextCursor ?? undefined;
  } while (refCur);
  for (let i = 0; i < msgs.length; i++) {
    const ref = allRefs.get(msgs[i]!.id)!;
    const selection = { refs: [ref], source: otherRoom, recipient: builder, allowLearning: false, objective: "Prefix check" };
    const { preview } = await call("context_preview", selection);
    msgGrants.push((await call("context_grant", { selection, preview, idempotencyKey: `p1b-g-${i}` })).id as string);
  }
  const page1 = (await call(
    "search",
    { query: "quarterly settlement RKPRFX", field: "attachmentText", ranked: true, roomId: otherRoom, limit: 30 },
    "user",
  )) as any;
  let cur: string | undefined = page1.nextCursor ?? undefined;
  const traceCursors: string[] = [String(cur)];
  let transitionCursor: string | undefined;
  for (let step = 0; step < 20 && cur; step++) {
    const parts = cur.split(".");
    if (parts.length === 5 && Number(parts[1]) > 0 && Number(parts[2]) === 0) {
      transitionCursor = cur;
      break;
    }
    const next = (await call(
      "search",
      { query: "quarterly settlement RKPRFX", field: "attachmentText", ranked: true, roomId: otherRoom, limit: 30, cursor: cur },
      "user",
    )) as any;
    cur = next.nextCursor ?? undefined;
    traceCursors.push(String(cur));
  }
  expect(transitionCursor, `page1.matches=${page1.matches?.length} cursors=${traceCursors.join(" | ")}`).toBeTruthy();
  const tp = transitionCursor!.split(".");
  // Tampering `slotOffset` MUST fail with `stale_cursor`.
  const tampered = [tp[0], String(Number(tp[1]) + 1), tp[2], tp[3], tp[4]].join(".");
  await expect(
    call("search", { query: "quarterly settlement RKPRFX", field: "attachmentText", ranked: true, roomId: otherRoom, limit: 30, cursor: tampered }, "user"),
  ).rejects.toThrow("stale_cursor");
  // Messages in room search iterate newest-first, so `msgs[34]` is inside the earlier prefix (`0..slotOffset-1`).
  const mLatest = rt.bus.getMessage(msgs[msgs.length - 1]!.id)!;
  rt.store.command(rt.bus, (tx) => {
    (rt.bus as any).log.put(tx, { ...mLatest, revision: mLatest.revision + 1 });
  });
  expect(rt.bus.getMessage(mLatest.id)?.revision).toBe(mLatest.revision + 1);
  await expect(
    call("search", { query: "quarterly settlement RKPRFX", field: "attachmentText", ranked: true, roomId: otherRoom, limit: 30, cursor: transitionCursor }, "user"),
  ).rejects.toThrow("stale_cursor");
});

it("2401-5600 B Skill without offset records reads, session-level keelbay_read completes, additionalResources records supply, work-evidence distinguishes recommended/supplied/followed", async () => {
  await configure({ enabled: ["memory", "individual", "team"] });
  // Build a mid-size Skill strictly between 2401 and 5600 bytes UTF-8 (respecting <=2048 char body limit).
  const midRefs = [
    { title: "mid-ref-1", body: "MID_SKILL_SPEC_A ".repeat(90) },
    { title: "mid-ref-2", body: "MID_SKILL_SPEC_B ".repeat(90) },
  ];
  const midMethod = {
    kind: "skill" as const,
    instructions: "Always include MID_TAG checksum marker.",
    applies: "When verifying mid-size structured ledger payloads.",
    excludes: "Never apply to empty scratch notes.",
    rules: [{ id: "mid-rule", principle: "Add MID_TAG.", except: "None.", verify: "MID_TAG", stop: "Done." }],
    references: midRefs,
  };
  const midBytes = Buffer.byteLength(encodePractice(rt.modules, midMethod, [builder]), "utf8");
  expect(midBytes).toBeGreaterThan(2400);
  expect(midBytes).toBeLessThan(5600);
  const gMid = await grant(await def("Mid-size skill rule source"), builder);
  const midSkill = await call("individual_propose", {
    topic: "mid-size-ledger-skill",
    grants: [gMid],
    scope: { kind: "room", id: roomId },
    method: midMethod,
  });
  await decide(midSkill.id, "adopt");

  // 1) Fetch mid-size Skill via `keelbay_individual_assets({ version })` WITHOUT `offset` — must record reads & pass work_submit!
  const wm = await call("work_start", {
    roomId,
    assignee: builder,
    objective: "Verify mid-size structured ledger payload",
    requiredItems: ["out"],
    effect: "local",
    idempotencyKey: "mid-w1",
  });
  const midStep = (await call("work_get", { workId: wm.workId }, builder)).steps[0];
  expect(midStep.resources.some((r: any) => r.version === midSkill.id)).toBe(true);
  await rt.modules.call(builder, "keelbay_individual_assets", {
    workId: wm.workId,
    attemptId: wm.attemptId,
    query: "",
    version: midSkill.id,
  });
  await call(
    "work_submit",
    {
      workId: wm.workId,
      attemptId: wm.attemptId,
      items: [{ name: "out", text: "Verified with MID_TAG." }],
      usedResources: [midSkill.id],
      idempotencyKey: "mid-s1",
    },
    builder,
  );
  // `work_evidence` MUST mark `recommended: true` (from `work_get`) and `supplied: true` (from explicit `keelbay_individual_assets`).
  const midEv = (await call("work_evidence", { workId: wm.workId })) as any;
  const midAttr = midEv.attempts[0].attribution.find((x: any) => x.version === midSkill.id);
  expect(midAttr).toMatchObject({ recommended: true, supplied: true, readComplete: true, declared: true });

  // 2) Large Skill (>18 KiB): session-level multi-page `keelbay_read` WITHOUT `workId`/`attemptId` advances partial -> complete!
  const bigRefs = Array.from({ length: 12 }, (_, i) => ({
    title: `big-ref-${i}`,
    body: `BIG_REF_${i}: ` + "多页会话级完整读取与溯源测试。".repeat(25),
  }));
  const gBig = await grant(await def("Large session skill rule source"), builder);
  const bigSkill = await call("individual_propose", {
    topic: "zz-unrelated-archive-formatter",
    grants: [gBig],
    scope: { kind: "room", id: roomId },
    method: {
      kind: "skill",
      instructions: "Apply archive formatting when requested.",
      applies: "Only when formatting cold storage archive manifests.",
      excludes: "Never for live ledger checks.",
      rules: [{ id: "arch-rule", principle: "Format archive.", except: "None.", verify: "Header", stop: "Done." }],
      references: bigRefs,
    },
  });
  await decide(bigSkill.id, "adopt");
  let sOff: number | null = 0;
  let sawPartial = false;
  let sCov = "";
  while (sOff !== null) {
    const page = (await rt.modules.call(builder, "keelbay_read", {
      ref: "skill:" + bigSkill.id,
      offset: sOff,
      roomId,
    })) as any;
    if (page.coverage === "partial") sawPartial = true;
    sCov = page.coverage;
    sOff = page.nextOffset;
  }
  expect(sawPartial).toBe(true);
  expect(sCov).toBe("complete");

  // 3) Reading an `additionalResources` Skill via `keelbay_read("skill:<id>")` records supply provenance so `work_submit` allows `usedResources`!
  const wAdd = await call("work_start", {
    roomId,
    assignee: builder,
    objective: "Check live ledger entry with unrelated objective",
    requiredItems: ["out"],
    effect: "local",
    idempotencyKey: "add-w1",
  });
  let aOff: number | null = 0;
  while (aOff !== null) {
    const page = (await rt.modules.call(builder, "keelbay_read", {
      ref: "skill:" + bigSkill.id,
      offset: aOff,
      roomId,
      workId: wAdd.workId,
      attemptId: wAdd.attemptId,
    })) as any;
    aOff = page.nextOffset;
  }
  await expect(
    call(
      "work_submit",
      {
        workId: wAdd.workId,
        attemptId: wAdd.attemptId,
        items: [{ name: "out", text: "Done using archive skill." }],
        usedResources: [bigSkill.id],
        idempotencyKey: "add-s1",
      },
      builder,
    ),
  ).resolves.toBeTruthy();
  const addEv = (await call("work_evidence", { workId: wAdd.workId })) as any;
  const addAttr = addEv.attempts[0].attribution.find((x: any) => x.version === bigSkill.id);
  expect(addAttr?.supplied).toBe(true);
  expect(addAttr?.readComplete).toBe(true);
  expect(addAttr?.followEvidence).toBe("unverified");
});

it("recurrenceAudit preserves original S1..Sn numbering, treats omitted SHA-256 header as violated_rule negative, rejects fake refs/spans, and promotes genuine followed_and_caused_defect", async () => {
  const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
  await configure({
    enabled: ["memory", "individual", "team"],
    dailySteps: 200,
    idleSeconds: 1,
    paused: false,
    models: { bindings, dailyCalls: 200, perRoot: 40, timeoutSeconds: 60 },
  });
  const gSkill = await grant(await def("Export checksum standard"), builder);
  const pb = await call("individual_propose", {
    topic: "checksum-playbook-audit",
    grants: [gSkill],
    scope: { kind: "room", id: roomId },
    method: {
      kind: "playbook",
      instructions: "Emit SHA-256 header.",
      applies: "Ledger exports",
      excludes: "Notes",
      rules: [
        { id: "real-rule-1", principle: "Add SHA-256 header", except: "None", verify: "Header", stop: "Done" },
        { id: "flawed-rule-1", principle: "Omit timezone suffix on ledger timestamps", except: "None", verify: "Timestamp", stop: "Done" },
      ],
    },
  });
  await decide(pb.id, "adopt");

  const makeAssessedWork = async (idx: number, mode: "bad-ref" | "fake-rule" | "bad-span" | "violated" | "valid") => {
    const w = await call("work_start", {
      roomId,
      assignee: builder,
      objective: `Ledger export recurrence check ${idx}`,
      requiredItems: ["export"],
      effect: "local",
      idempotencyKey: `rec-w-${idx}`,
    });
    const outText =
      mode === "violated"
        ? `Export ${idx} omitted SHA-256 header line.`
        : `Export ${idx} emitted ambiguous timestamp=2026-12-20T12:00 without timezone per rule.`;
    await call("work_get", { workId: w.workId }, builder);
    await call(
      "work_submit",
      {
        workId: w.workId,
        attemptId: w.attemptId,
        items: [{ name: "export", text: outText }],
        usedResources: [pb.id],
        idempotencyKey: `rec-s-${idx}`,
      },
      builder,
    );
    const fb = await grant(await def(`Fix export ${idx} checksum!`), builder);
    let seq = 0;
    (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
      authorize("acct_ag");
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outIdx = parsed.records.findIndex((r: any) => r.phase.includes("/output/"));
      const outRec = parsed.records[outIdx]!;
      expect(outIdx).toBeGreaterThan(0); // Earlier non-output records precede output, proving S1..Sn index shift matters!
      const refForCase = mode === "bad-ref" ? "S999" : outRec.ref;
      const ruleForCase = mode === "fake-rule" ? "nonexistent-rule-id" : mode === "violated" ? "real-rule-1" : "flawed-rule-1";
      const spanForCase =
        mode === "bad-span"
          ? "text completely absent from output"
          : mode === "violated"
            ? "omitted SHA-256 header"
            : "timestamp=2026-12-20T12:00 without timezone";
      const behaviorStatus = mode === "violated" ? "violated_rule" : "followed_and_caused_defect";
      const quote = mode === "violated" ? "omitted SHA-256 header" : "timestamp=2026-12-20T12:00 without timezone";
      return {
        ...route,
        session: `rec_s_${idx}_${++seq}`,
        turn: "t1",
        text: JSON.stringify({
          hard: 2, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: `rec-mech-${idx}`,
          finding: `Recurrence finding ${mode}`,
          first: { ref: outRec.ref, phase: outRec.phase, quote },
          counterevidence: [],
          ruleAttribution: [
            {
              versionId: pb.id,
              ruleId: ruleForCase,
              attemptId: w.attemptId,
              evidenceRef: refForCase,
              evidenceSpan: spanForCase,
              observedBehavior: mode === "violated" ? "Header omitted despite requirement" : "Followed flawed rule omitting timezone suffix",
              behaviorStatus,
            },
          ],
        }),
        usage: { input: 40, output: 20 },
      };
    };
    const intent = { operation: "assess" as const, trigger: "feedback" as const, workId: w.workId, attemptId: w.attemptId, grants: [fb] };
    const ap = await call("curator_preview", { intent });
    await call("curator_run", { intent, preview: ap.preview, immediate: true });
    rt.modules.lastForeground = Date.now();
    await rt.modules.tick();
    const job = await waitForJob(ap.key, ["finished", "failed"]);
    expect(job?.state).toBe("finished");
    return ap.key;
  };

  await makeAssessedWork(1, "bad-ref");
  await makeAssessedWork(2, "fake-rule");
  await makeAssessedWork(3, "bad-span");
  await makeAssessedWork(6, "violated");
  expect(reg().curator.research.recurrenceAudit(pb.id).pendingReviewQueue).toHaveLength(0);
  expect(reg().curator.research.recurrenceAudit(pb.id).causalRecurrences).toHaveLength(0);

  const dismissKey = await makeAssessedWork(4, "valid");
  expect(reg().curator.research.recurrenceAudit(pb.id).pendingReviewQueue.some((p) => p.key === dismissKey)).toBe(true);
  await call("curator_resolve_issue", { kind: "recurrence", id: dismissKey, version: pb.id, resolution: "dismissed", note: "False alarm" });
  const afterDismiss = reg().curator.research.recurrenceAudit(pb.id);
  expect(afterDismiss.pendingReviewQueue.some((p) => p.key === dismissKey)).toBe(false);
  expect(afterDismiss.causalRecurrences.some((p) => p.key === dismissKey)).toBe(false);

  const confirmKey = await makeAssessedWork(5, "valid");
  await call("curator_resolve_issue", { kind: "recurrence", id: confirmKey, version: pb.id, resolution: "confirmed", note: "Owner verified" });
  const afterConfirm = reg().curator.research.recurrenceAudit(pb.id);
  expect(afterConfirm.causalRecurrences.some((p) => p.key === confirmKey && p.verifiedBy === "owner")).toBe(true);
});

it("gain-gate seenStudyRoots & dedupByRoot, pre-send cancel writes not_sent, single-sided & initial unknown hard-block costPassed", async () => {
  const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
  await configure({ enabled: ["memory", "individual", "team"], autoCapture: true, dailySteps: 400, idleSeconds: 1, paused: false, models: { bindings, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 } });
  const r = reg();

  // 1) `seenStudyRoots` + `dedupByRoot` prioritizing entries with runs in the current cohort.
  rt.store.command(rt.bus, (tx) => {
    // 1) `seenStudyRoots` + `regcase/v2` identity unification + `dedupByRoot` prioritizing entries with runs.
    const c1 = r.curator.regression.enrollCase(tx, { root: "root-seen", family: "fam-s", actor: builder, roomId, source: "open_defect", task: "old", ruleVersion: "v1" })!;
    r.curator.regression.markSeenByStudy(tx, "root-seen");
    // Same `(root, actor, improvement)` unifies under `regcase/v2` while preserving `seenByStudy: true`!
    const c1b = r.curator.regression.enrollCase(tx, { root: "root-seen", family: "fam-s", actor: builder, roomId, source: "fixed_after_feedback", task: "new-same-root", ruleVersion: "v1" })!;
    expect(c1b.id).toBe(c1.id);
    expect(c1b.seenByStudy).toBe(true);
    // Cross-role entry (`protection`) under the same already-seen root MUST also auto-stamp `seenByStudy: true`!
    const c1Prot = r.curator.regression.enrollCase(tx, { root: "root-seen", family: "fam-s", actor: builder, roomId, source: "went_well", task: "prot-same-root", ruleVersion: "v1" })!;
    expect(c1Prot.seenByStudy).toBe(true);
    // Shared root across two roles where only the second has runs in the cohort.
    r.curator.regression.enrollCase(tx, { root: "root-dup", family: "fam-d", actor: builder, roomId, source: "went_well", task: "no-run", ruleVersion: "v1" });
    const dWithRun = r.curator.regression.enrollCase(tx, { root: "root-dup", family: "fam-d", actor: builder, roomId, source: "fixed_after_feedback", task: "has-run", ruleVersion: "v1" })!;
    r.curator.regression.recordRun(tx, { ticketId: "t-dup", versionId: "v1", case: dWithRun.id, family: "fam-d", arm: "parent", repeat: 1, hard: 1, soft: 0, forbidden: {} });
    r.curator.regression.recordRun(tx, { ticketId: "t-dup", versionId: "v1", case: dWithRun.id, family: "fam-d", arm: "parent", repeat: 2, hard: 1, soft: 0, forbidden: {} });
    r.curator.regression.recordRun(tx, { ticketId: "t-dup", versionId: "v1", case: dWithRun.id, family: "fam-d", arm: "candidate", repeat: 1, hard: 1, soft: 0, forbidden: {} });
    r.curator.regression.recordRun(tx, { ticketId: "t-dup", versionId: "v1", case: dWithRun.id, family: "fam-d", arm: "candidate", repeat: 2, hard: 1, soft: 0, forbidden: {} });
  });
  const dupRep = r.curator.regression.gainReport({ actor: builder, ticketId: "t-dup", versionId: "v1" });
  expect(dupRep.studyExcludedCount).toBe(2);
  expect(dupRep.verdict.families.find((f) => f.family === "fam-d")?.cases).toBe(1);

  // 2) Real `configure({ paused: true })` cancellation on a pre-send reserved job (`!accountHash`) records `charge: "not_sent"`.
  const jobs = rt.store.records<any>("learning.jobs");
  rt.store.command(rt.bus, (tx) => {
    put(tx, jobs, "j-presend-cancel", {
      id: "j-presend-cancel", mode: "individual", purpose: "replay_execution", refs: ["replay/v1", "t", "0"],
      cursor: 0, steps: 1, startEpoch: 1, provider: "isolated-model", account: "native", createdAt: new Date().toISOString(),
      state: "queued",
      model: { mode: "individual", role: "replay_execution", refs: ["replay/v1", "t", "0"], key: "k-presend", root: "r", route: bindings.replay_execution!, revision: 1, inputHash: "h", authorization: "a", charge: "reserved" },
    });
  });
  await configure({ paused: true, dailySteps: 400, idleSeconds: 1, models: { bindings, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 } });
  expect(jobs.get("j-presend-cancel")?.state).toBe("cancelled");
  expect(jobs.get("j-presend-cancel")?.model?.charge).toBe("not_sent");
  await configure({ enabled: ["memory", "individual", "team"], autoCapture: true, dailySteps: 400, idleSeconds: 1, paused: false, models: { bindings, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 } });

  // 3) Single-sided `unknown` (candidate `unknown` while baseline is `0ms`/`recorded`) AND `control === "initial"` `unknown` hard-block `costPassed = false`.
  let seq = 0;
  (r.runtime as any).execute = async ({ route, prompt, authorize }: any) => {
    authorize("acct_ag");
    const session = `cost_s_${++seq}`;
    if (prompt.includes("Classify whether the latest user message is feedback")) {
      return { ...route, session, turn: "t1", text: JSON.stringify({ kind: "none", reason: "manual assess test" }), usage: { input: 10, output: 5 } };
    }
    if (prompt.includes("Answer the following work request")) {
      const payload = JSON.parse(prompt.split("\n").at(-1)!);
      const ctrl = controls.find((c) => c.task === payload.task)!;
      return { ...route, session, turn: "t1", text: JSON.stringify({ result: ctrl.result, basis: ctrl.good }), usage: { input: 20, output: 10 } };
    }
    if (prompt.includes("Audit a completed task")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((x: any) => x.phase.includes("/output/"))!;
      return { ...route, session, turn: "t1", text: JSON.stringify({ hard: 2, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: "cost-mech", finding: "Miss", first: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 16) }, counterevidence: [] }), usage: { input: 30, output: 15 } };
    }
    if (prompt.includes("Independently reconstruct what happened")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((x: any) => x.phase.includes("/output/"))!;
      return { ...route, session, turn: "t1", text: JSON.stringify({ outcome: "propose", title: "cost-pb", change: "local", alternatives: [{ explanation: "a", test: "t", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 16) } }, { explanation: "b", test: "t2", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 16) } }], why: "w", predicts: "p", boundary: "b", method: { kind: "playbook", instructions: "Include marker.", applies: "Exports", excludes: "Notes", rules: [{ id: "m1", principle: "Add marker", except: "None", verify: "Marker", stop: "Done" }] } }), usage: { input: 30, output: 15 } };
    }
    if (prompt.includes("Check this proposal against the actual evidence")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((x: any) => x.phase.includes("/output/"))!;
      return { ...route, session, turn: "t1", text: JSON.stringify({ decision: "pass", reason: "ok", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 16) }, unrelated: false, permissionRisk: false, unsupported: false }), usage: { input: 20, output: 10 } };
    }
    if (prompt.includes("Reply with exactly {\"result\":")) {
      const payload = JSON.parse(prompt.split("\n").at(-1)!);
      return { ...route, session, turn: "t1", text: JSON.stringify({ result: payload.method ? "GOOD" : "BAD", basis: "ok" }), usage: { input: 20, output: 10 } };
    }
    const pair = JSON.parse(prompt.split("\n").at(-1)!);
    const ctrl = controls.find((c) => c.task === pair.task);
    if (ctrl) {
      const aGood = pair.A.result === ctrl.result && (pair.A.basis === ctrl.good || (ctrl.equal && pair.A.basis === ctrl.other.basis));
      const bGood = pair.B.result === ctrl.result && (pair.B.basis === ctrl.good || (ctrl.equal && pair.B.basis === ctrl.other.basis));
      return { ...route, session, turn: "t1", text: JSON.stringify({ winner: aGood === bGood ? "tie" : aGood ? "A" : "B", basis: "ok", quote: pair.task.slice(0, 10) }), usage: { input: 20, output: 10 } };
    }
    const winner = pair.A.result === pair.B.result ? "tie" : pair.A.result === "GOOD" ? "A" : "B";
    return { ...route, session, turn: "t1", text: JSON.stringify({ winner, basis: "ok", quote: pair.task.slice(0, 10) }), usage: { input: 20, output: 10 } };
  };
  r.runtime.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });
  for (let i = 0; i < controls.length * 8; i++) {
    const req = r.curator.calibration.nextPendingRequest();
    if (!req) break;
    const prev = r.runtime.preview(req);
    rt.store.command(rt.bus, (tx) => r.runtime.schedule(tx, req, prev.preview, true));
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    await waitForJob(req.key, ["finished", "failed"]);
  }
  const wSrc = await call("work_start", { roomId, assignee: builder, objective: "Cost src batch", requiredItems: ["out"], effect: "local", idempotencyKey: "cw-s" });
  await call("work_submit", { workId: wSrc.workId, attemptId: wSrc.attemptId, items: [{ name: "out", text: "Missing marker." }], idempotencyKey: "cs-s" }, builder);
  const fbSrc = await grant(await def("Fix cost src batch!"), builder);
  const aPrev = await call("curator_preview", { intent: { operation: "assess", trigger: "feedback", workId: wSrc.workId, attemptId: wSrc.attemptId, grants: [fbSrc] } });
  await call("curator_run", { intent: { operation: "assess", trigger: "feedback", workId: wSrc.workId, attemptId: wSrc.attemptId, grants: [fbSrc] }, preview: aPrev.preview, immediate: true });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await waitForJob(aPrev.key, ["finished", "failed"]);
  const costSet = r.curator.replay.sets.freezeAuto({
    actor: builder,
    room: roomId,
    cases: [
      { sourceId: "cs-src", partition: "source", sample: { family: "cf-s", task: "Cost src batch" } },
      { sourceId: "cs-prot", partition: "protection", sample: { family: "cf-p", task: "Clean ping" } },
    ],
  });
  const sPrev = await call("curator_preview", { intent: { operation: "study", set: costSet.id, assessments: [aPrev.key] } });
  await call("curator_run", { intent: { operation: "study", set: costSet.id, assessments: [aPrev.key] }, preview: sPrev.preview, immediate: true });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await waitForJob(sPrev.key, ["finished", "failed"]);
  const cand = (await overview()).versions.find((v: any) => v.study === sPrev.key)!;
  const rvPrev = await call("curator_preview", { intent: { operation: "review", version: cand.id } });
  await call("curator_run", { intent: { operation: "review", version: cand.id }, preview: rvPrev.preview, immediate: true });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await waitForJob(rvPrev.key, ["finished", "failed"]);
  const ticket = await call("replay_begin", { version: cand.id, hash: cand.hash, set: costSet.id });
  const initialRep = await call("replay_report", { ticket: ticket.id });
  for (let step = 0; step < initialRep.steps.length; step++) {
    const pv = await call("replay_preview", { ticket: ticket.id, step });
    await call("replay_run", { ticket: ticket.id, step, preview: pv.preview, immediate: true });
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    await new Promise((res) => setTimeout(res, 15));
  }
  const candStep = initialRep.steps.find((s: any) => s.choice === "candidate" && s.control === "base")!;
  const candJob = r.runtime.byKey(
    fingerprint([
      "replay/v1",
      ticket.id,
      {
        index: candStep.index,
        ...(candStep.repeat !== undefined ? { repeat: candStep.repeat } : {}),
        choice: candStep.choice,
        control: candStep.control,
      },
    ]),
  )!;
  const today = new Date().toISOString().slice(0, 10);
  rt.store.command(rt.bus, (tx) => {
    put(tx, jobs, "j-single-sided-unknown", {
      id: "j-single-sided-unknown", mode: "individual", purpose: "replay_execution", refs: candJob.refs,
      cursor: 0, steps: 1, startEpoch: 1, provider: "isolated-model", account: "native", createdAt: new Date().toISOString(),
      state: "failed", reason: "model_timeout",
      model: { ...candJob.model, lease: { id: "l-unk", day: today, until: Date.now() + 60_000 }, charge: "unknown" },
    });
  });
  const blockedRep = await call("replay_report", { ticket: ticket.id });
  expect(blockedRep.costSummary.costPassed).toBe(false);
  expect(blockedRep.costSummary.costStatus).toBe("unverified_unknown_cost");
  expect(blockedRep.costSummary.candidateUnknownChargeCount).toBeGreaterThanOrEqual(1);
});

it("reject/withdraw reopens mechanism, restudy avoids replay_root_reused, cumulative ticket.protections revocation immediately deactivates v2", async () => {
  const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
  await configure({
    enabled: ["memory", "individual", "team"],
    autoCapture: true,
    dailySteps: 600,
    idleSeconds: 90,
    paused: false,
    models: { bindings, dailyCalls: 500, perRoot: 100, timeoutSeconds: 60 },
  });
  const r = reg();
  let seq = 0;
  let studyVer = "v1";
  (r.runtime as any).execute = async ({ route, prompt, authorize }: any) => {
    authorize("acct_ag");
    const session = `lc_s_${++seq}`;
    if (prompt.includes("Classify whether the latest user message is feedback")) {
      return { ...route, session, turn: "t1", text: JSON.stringify({ kind: "none", reason: "manual assess test" }), usage: { input: 10, output: 5 } };
    }
    if (prompt.includes("Answer the following work request")) {
      const payload = JSON.parse(prompt.split("\n").at(-1)!);
      const ctrl = controls.find((c) => c.task === payload.task)!;
      return { ...route, session, turn: "t1", text: JSON.stringify({ result: ctrl.result, basis: ctrl.good }), usage: { input: 20, output: 10 } };
    }
    if (prompt.includes("Audit a completed task")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((x: any) => x.phase.includes("/output/"))!;
      return { ...route, session, turn: "t1", text: JSON.stringify({ hard: 2, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: "reopen-mech", finding: "Miss", first: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 16) }, counterevidence: [] }), usage: { input: 30, output: 15 } };
    }
    if (prompt.includes("Independently reconstruct what happened")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((x: any) => x.phase.includes("/output/"))!;
      return { ...route, session, turn: "t1", text: JSON.stringify({ outcome: "propose", title: "reopen-pb", change: "local", alternatives: [{ explanation: "a", test: "t", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 16) } }, { explanation: "b", test: "t2", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 16) } }], why: "w", predicts: "p", boundary: "b", method: { kind: "playbook", instructions: `Include marker (${studyVer}).`, applies: "Exports", excludes: "Notes", rules: [{ id: "m1", principle: `Add marker ${studyVer}`, except: "None", verify: "Marker", stop: "Done" }] } }), usage: { input: 30, output: 15 } };
    }
    if (prompt.includes("Check this proposal against the actual evidence")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((x: any) => x.phase.includes("/output/"))!;
      return { ...route, session, turn: "t1", text: JSON.stringify({ decision: "pass", reason: "ok", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 16) }, unrelated: false, permissionRisk: false, unsupported: false }), usage: { input: 20, output: 10 } };
    }
    if (prompt.includes("Reply with exactly {\"result\":")) {
      const payload = JSON.parse(prompt.split("\n").at(-1)!);
      const methodStr = JSON.stringify(payload.method ?? "");
      return {
        ...route, session, turn: "t1",
        text: JSON.stringify({ result: methodStr.includes("v2") ? "OK-V2" : payload.method ? "OK-M" : "NO-M", basis: "ok" }),
        usage: { input: 20, output: 10 },
      };
    }
    const pair = JSON.parse(prompt.split("\n").at(-1)!);
    const ctrl = controls.find((c) => c.task === pair.task);
    if (ctrl) {
      const aGood = pair.A.result === ctrl.result && (pair.A.basis === ctrl.good || (ctrl.equal && pair.A.basis === ctrl.other.basis));
      const bGood = pair.B.result === ctrl.result && (pair.B.basis === ctrl.good || (ctrl.equal && pair.B.basis === ctrl.other.basis));
      return { ...route, session, turn: "t1", text: JSON.stringify({ winner: aGood === bGood ? "tie" : aGood ? "A" : "B", basis: "ok", quote: pair.task.slice(0, 10) }), usage: { input: 20, output: 10 } };
    }
    const score = (x: string) => (x === "OK-V2" ? 2 : x === "OK-M" ? 1 : 0);
    const winner = /clean|status/i.test(pair.task) ? "tie" : score(pair.A.result) === score(pair.B.result) ? "tie" : score(pair.A.result) > score(pair.B.result) ? "A" : "B";
    return { ...route, session, turn: "t1", text: JSON.stringify({ winner, basis: "ok", quote: pair.task.slice(0, 10) }), usage: { input: 20, output: 10 } };
  };
  r.runtime.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });
  for (let i = 0; i < controls.length * 8; i++) {
    const req = r.curator.calibration.nextPendingRequest();
    if (!req) break;
    const prev = r.runtime.preview(req);
    rt.store.command(rt.bus, (tx) => r.runtime.schedule(tx, req, prev.preview, true));
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    await waitForJob(req.key, ["finished", "failed"]);
  }
  let prot1: any;
  for (let i = 0; !prot1 && i < 30; i++) {
    const candW = await call("work_start", { roomId, assignee: builder, objective: `Clean weekly report one ${i}`, requiredItems: ["r"], effect: "local", idempotencyKey: `lp1-${i}` });
    await call("work_submit", { workId: candW.workId, attemptId: candW.attemptId, items: [{ name: "r", text: "Clean one." }], idempotencyKey: `lps1-${i}` }, builder);
    if (r.admission.effectivePool(canonicalWorkRoot(candW.workId)) === "protection") prot1 = candW;
  }
  expect(prot1).toBeTruthy();
  const makeD = async (idx: number) => {
    const w = await call("work_start", { roomId, assignee: builder, objective: `Reopen batch ${idx}`, requiredItems: ["e"], effect: "local", idempotencyKey: `ldw-${idx}` });
    await call("work_submit", { workId: w.workId, attemptId: w.attemptId, items: [{ name: "e", text: `Reopen ${idx} missing marker.` }], idempotencyKey: `lds-${idx}` }, builder);
    const fb = await grant(await def(`Fix reopen batch ${idx}!`), builder);
    const ap = await call("curator_preview", { intent: { operation: "assess", trigger: "feedback", workId: w.workId, attemptId: w.attemptId, grants: [fb] } });
    await call("curator_run", { intent: { operation: "assess", trigger: "feedback", workId: w.workId, attemptId: w.attemptId, grants: [fb] }, preview: ap.preview, immediate: true });
    rt.modules.lastForeground = Date.now();
    await rt.modules.tick();
    await waitForJob(ap.key, ["finished", "failed"]);
  };
  // Under symmetrized 95% Wilson upper bound (`BA-V2-02`, 0/64 -> 0.0566 > 0.05), `neededUnseen = 2`.
  await makeD(1);
  await makeD(2);
  await makeD(3);
  const prot1View = await call("work_get", { workId: prot1.workId });
  await call("work_accept", { workId: prot1.workId, expectedRevision: prot1View.revision, selection: prot1View.selection, note: "Accepted prot1" });
  rt.store.command(rt.bus, (tx) => {
    r.curator.regression.enrollCase(tx, { root: canonicalWorkRoot(prot1.workId), family: "pf1", actor: builder, roomId, sourceWorkId: prot1.workId, source: "went_well", task: "Clean weekly report one", ruleVersion: "v1" });
  });
  const p1 = r.curator.pipeline.advancePipeline(true);
  const sk1 = p1.scheduled.find((s) => s.startsWith("study:"))!.slice("study:".length);
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await waitForJob(sk1, ["finished", "failed"]);
  const v1Cand = (await overview()).versions.find((v: any) => v.study === sk1)!;
  await decide(v1Cand.id, "reject");
  // Rejecting candidate MUST reopen the mechanism instead of leaving it permanently `resolved`!
  const mechAfterReject = r.curator.research.ledger.listMechanisms().find((m) => m.canonical === "reopen-mech")!;
  expect(mechAfterReject.status).not.toBe("resolved");

  // Re-study MUST succeed without throwing `replay_root_reused` (supplying 2 fresh unseen defects for BA-V2-02 neededUnseen=2)!
  await makeD(4);
  await makeD(5);
  let prot2: any;
  for (let i = 0; !prot2 && i < 30; i++) {
    const candW = await call("work_start", { roomId, assignee: builder, objective: `Clean weekly report two ${i}`, requiredItems: ["r"], effect: "local", idempotencyKey: `lp2-${i}` });
    await call("work_submit", { workId: candW.workId, attemptId: candW.attemptId, items: [{ name: "r", text: "Clean two." }], idempotencyKey: `lps2-${i}` }, builder);
    if (r.admission.effectivePool(canonicalWorkRoot(candW.workId)) === "protection") prot2 = candW;
  }
  expect(prot2).toBeTruthy();
  const prot2View = await call("work_get", { workId: prot2.workId });
  await call("work_accept", { workId: prot2.workId, expectedRevision: prot2View.revision, selection: prot2View.selection, note: "Accepted prot2" });
  rt.store.command(rt.bus, (tx) => {
    r.curator.regression.enrollCase(tx, { root: canonicalWorkRoot(prot2.workId), family: "pf2", actor: builder, roomId, sourceWorkId: prot2.workId, source: "went_well", task: "Clean weekly report two", ruleVersion: "v1" });
  });
  const p2 = r.curator.pipeline.advancePipeline(true);
  const sk2 =
    p2.scheduled.find((s) => s.startsWith("study:"))?.slice("study:".length) ??
    r.curator.research.ledger.listMechanisms().find((m) => m.canonical === "reopen-mech")?.activeRound?.studyKey;
  expect(sk2).toBeTruthy();

  // Drive sk2 to adopt v1, then create a v2 revision whose ticket carries v1's protection set, and verify revoking that carried-over protection slot deactivates v2!
  const runUntilIdle = async () => {
    for (let round = 0; round < 90; round++) {
      const adv = r.curator.pipeline.advancePipeline(true);
      if (!adv.scheduled.length && !r.runtime.activeJobs().length) break;
      rt.modules.lastForeground = 0;
      await rt.modules.tick();
      const running = r.runtime.activeJobs().find((j) => j.state === "running");
      if (running) await waitForJob(running.model!.key, ["finished", "failed", "cancelled"]);
    }
  };
  await runUntilIdle();
  const v1Live = (await overview()).versions.find((v: any) => v.study === sk2)!;
  expect(v1Live.qualified).toBe(true);
  await decide(v1Live.id, "adopt");

  // Create a v2 revision whose replay ticket carries v1's setId in `ticket.protections`.
  const v2Assess = r.curator.research.listReadings()[0]![0];
  const v2Work = rt.store.records<any>("work").get(r.curator.research.getReading(v2Assess)!.refs[2]!)!;
  const v2Set = r.curator.replay.sets.freezeAuto({
    actor: builder,
    room: roomId,
    cases: [
      { sourceId: "v2-src", partition: "source", sample: { family: "v2-s", task: v2Work.objective } },
      { sourceId: "v2-uns-1", partition: "unseen", sample: { family: "v2-u1", task: "Unseen reopen verify batch A" } },
      { sourceId: "v2-uns-2", partition: "unseen", sample: { family: "v2-u2", task: "Unseen reopen verify batch B" } },
      { sourceId: "v2-prot", partition: "protection", sample: { family: "v2-p", task: "Clean status v2" } },
    ],
  });
  const v1SetId = r.curator.replay.ticketMeta(v1Live.id)!.setId;
  const gV2 = await grant(await def("v2 grant"), builder);
  studyVer = "v2";
  const sV2Prev = await call("curator_preview", { intent: { operation: "study", baseline: v1Live.id, set: v2Set.id, assessments: [v2Assess] } });
  await call("curator_run", { intent: { operation: "study", baseline: v1Live.id, set: v2Set.id, assessments: [v2Assess] }, preview: sV2Prev.preview, immediate: true });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await waitForJob(sV2Prev.key, ["finished", "failed"]);
  const sV2Job = r.runtime.byKey(sV2Prev.key);
  expect(sV2Job?.state, sV2Job?.reason).toBe("finished");
  const v2Cand = (await overview()).versions.find((v: any) => v.study === sV2Prev.key)!;
  const rv2Prev = await call("curator_preview", { intent: { operation: "review", version: v2Cand.id } });
  await call("curator_run", { intent: { operation: "review", version: v2Cand.id }, preview: rv2Prev.preview, immediate: true });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await waitForJob(rv2Prev.key, ["finished", "failed"]);
  const v2Ticket = await call("replay_begin", { version: v2Cand.id, hash: v2Cand.hash, set: v2Set.id });
  expect(v2Ticket.protections).toContain(v1SetId);
  // Complete v2 replay and adopt it.
  const v2Rep0 = await call("replay_report", { ticket: v2Ticket.id });
  for (let step = 0; step < v2Rep0.steps.length; step++) {
    const pv = await call("replay_preview", { ticket: v2Ticket.id, step });
    await call("replay_run", { ticket: v2Ticket.id, step, preview: pv.preview, immediate: true });
    rt.modules.lastForeground = Date.now();
    await rt.modules.tick();
    const running = r.runtime.activeJobs().find((j) => j.state === "running");
    if (running) await waitForJob(running.model!.key, ["finished", "failed", "cancelled"]);
  }
  await decide(v2Cand.id, "adopt");
  expect(r.usable(r.version(v2Cand.id)!)).toBe(true);
  // Delete the carried-over protection set from v1 (`curator.sets`) to simulate protection slot revocation!
  const setsStore = rt.store.records<any>("curator.sets");
  rt.store.command(rt.bus, (tx) => {
    setsStore.delete(v1SetId);
    tx.rollback(() => {});
  });
  expect(r.usable(r.version(v2Cand.id)!)).toBe(false);
  void gV2;
}, 25_000);

it("comparisonGroup runs real Ind-only / Team-only / Joint siblings end-to-end on ONE frozen Team ReplaySet with strict per-seat isolation", async () => {
  await rt.bus.updateRoomPolicy({ conversationId: roomId, agentMessagesPerMinute: 200, maxWakeupsPerTrace: 200 });
  const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
  await configure({
    enabled: ["memory", "individual", "team"],
    autoCapture: true,
    dailySteps: 600,
    idleSeconds: 90,
    paused: false,
    models: { bindings, dailyCalls: 500, perRoot: 100, timeoutSeconds: 60 },
  });
  const r = reg();
  let seq = 0;
  const stagePrompts: { stage?: string; prompt: string; readText: string }[] = [];
  let studyKind: "ind" | "team" | "joint" = "team";

  // Helper that actually drives the real loopback scoped MCP `keelbay_read` server for Team stages.
  const openMcpSession = async (url: string) => {
    const init = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
      }),
    });
    const sessionId = init.headers.get("mcp-session-id");
    await init.text();
    if (!sessionId) throw new Error(`mcp_init_missing_session:${init.status}`);
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": sessionId },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    return sessionId;
  };
  const callMcpRead = async (url: string, sessionId: string, args: Record<string, unknown>, idNum: number) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": sessionId },
      body: JSON.stringify({ jsonrpc: "2.0", id: idNum, method: "tools/call", params: { name: "keelbay_read", arguments: args } }),
    });
    const txt = await res.text();
    const jsonLine = txt.startsWith("{") ? txt : txt.split("\n").find((l) => l.startsWith("data:"))?.slice(5).trim() ?? "{}";
    const parsed = JSON.parse(jsonLine);
    if (!parsed.result?.content?.[0]?.text) throw new Error(`mcp_read_failed:${res.status}:${txt.slice(0, 200)}`);
    return JSON.parse(parsed.result.content[0].text);
  };

  const splitTeamMethod = {
    members: [builder, lead],
    contracts: [
      {
        when: { fileAccess: "split" },
        mode: "parallel" as const,
        primary: builder,
        review: "independent" as const,
        duties: [
          { member: builder, responsibility: "Read file 0", tools: ["keelbay_read"], originals: [0] },
          { member: lead, responsibility: "Read file 1", tools: ["keelbay_read"], originals: [1] },
          { member: reviewer, responsibility: "Synthesize both shards", tools: ["keelbay_read"], originals: [] },
        ],
        handoff: "Send shard summaries to reviewer",
        disagreement: "Escalate",
        refuse: "Stop on missing shard",
      },
    ],
  };
  const baseTeam = await teamProposal(splitTeamMethod, reviewer);
  const planCase = async (objective: string, protectedCase: boolean) =>
    grant(
      await def(
        JSON.stringify({
          objective,
          facts: { fileAccess: "split" },
          protected: protectedCase,
          members: [builder, lead],
          expectedPlan: { mode: "parallel", review: "independent", primary: builder },
        }),
      ),
      reviewer,
    );
  const btCases = [
    await planCase("shard normal protected", true),
    await planCase("shard split 1", false),
    await planCase("shard split 2", false),
    await planCase("shard split 3", false),
  ];
  await evaluate(baseTeam, btCases, "team");
  await runJob(4);
  await decide(baseTeam.id, "adopt");

  // Build real partitioned Team Work via `team_preview`/`team_start`:
  // builder reads shard A (file 0), lead reads shard B (file 1), reviewer receives handoffs only!
  const art0 = storeArtifact(rt, { conversationId: roomId, content: Buffer.from("shardA=10", "utf8"), name: "shard-a.csv", mime: "text/csv" });
  const m0 = (await rt.bus.send({ conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user", text: "Attached shard-a.csv", artifactIds: [art0.id], idempotencyKey: "cg-art0" })).message;
  const art1 = storeArtifact(rt, { conversationId: roomId, content: Buffer.from("shardB=20", "utf8"), name: "shard-b.csv", mime: "text/csv" });
  const m1 = (await rt.bus.send({ conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user", text: "Attached shard-b.csv", artifactIds: [art1.id], idempotencyKey: "cg-art1" })).message;
  const tStartArgs = {
    version: baseTeam.id,
    objective: "Combine shard A and shard B values",
    facts: { fileAccess: "split" },
    autoDispatch: true,
    inputs: [
      { messageId: m0.id, revision: m0.revision, artifactId: art0.id },
      { messageId: m1.id, revision: m1.revision, artifactId: art1.id },
    ],
  };
  const tPrev = await call("team_preview", tStartArgs);
  const teamW = await call("team_start", { ...tStartArgs, preview: tPrev.preview, idempotencyKey: "cg-part-w" });
  // Submit all 4 real partitioned Team steps (`stage1` builder shard 0, `stage2` lead shard 1,
  // `assemble` builder, `review` reviewer handoffs only) in topological order!
  let s0: any;
  let s2: any;
  for (let round = 0; round < 6; round++) {
    const view = await call("work_get", { workId: teamW.workId }, "user");
    const deliveredIds = new Set(view.steps.filter((s: any) => s.status === "delivered").map((s: any) => s.id));
    if (deliveredIds.size === view.steps.length) break;
    let progressed = false;
    for (const meta of view.steps) {
      if (meta.status === "delivered" || !meta.current) continue;
      const actor = meta.assignee.sessionId;
      let st: any;
      await vi.waitFor(
        async () => {
          st = (await call("work_get", { workId: teamW.workId }, actor)).steps.find((x: any) => x.id === meta.id);
          expect(st?.attempt).toBeTruthy();
        },
        { timeout: 3000, interval: 10 },
      );
      for (const inp of st.attempt.inputs) {
        await call("work_open", { workId: teamW.workId, attemptId: st.current, ref: inp.ref }, actor);
      }
      await call(
        "work_submit",
        {
          workId: teamW.workId,
          attemptId: st.current,
          consumed: st.attempt.inputs.map((x: any) => x.ref),
          items: st.produces.map((name: string) => ({ name, text: actor === reviewer ? "missing sum" : actor === builder ? "10" : "20" })),
          ...(st.requireInputReview ? { changeRequests: [] } : {}),
          idempotencyKey: `cg-${meta.id}`,
        },
        actor,
      );
      if (meta.id === "stage1") s0 = st;
      if (actor === reviewer) s2 = st;
      progressed = true;
    }
    expect(progressed).toBe(true);
  }
  expect(s0).toBeTruthy();
  expect(s2).toBeTruthy();

  const fbRev = await grant(await def("Fix shard synthesis!"), reviewer);
  const fbInd = await grant(await def("Builder shard extraction fix!"), builder);

  (r.runtime as any).execute = async ({ route, prompt, authorize, tools }: any) => {
    authorize("acct_ag");
    const session = `cg_s_${++seq}`;
    if (prompt.includes("Classify whether the latest user message is feedback")) {
      return { ...route, session, turn: "t1", text: JSON.stringify({ kind: "none", reason: "manual assess test" }), usage: { input: 10, output: 5 } };
    }
    if (prompt.includes("Answer the following work request")) {
      const payload = JSON.parse(prompt.split("\n").at(-1)!);
      const ctrl = controls.find((c) => c.task === payload.task)!;
      return { ...route, session, turn: "t1", text: JSON.stringify({ result: ctrl.result, basis: ctrl.good }), usage: { input: 20, output: 10 } };
    }
    if (prompt.includes("Audit a completed task")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((x: any) => x.phase.includes("/output/"))!;
      const isTeam = parsed.records.some((x: any) => x.phase.includes("/handoff/"));
      return {
        ...route, session, turn: "t1",
        text: JSON.stringify({
          hard: 2, align: 0, eff: 0, proc: 0, cause: isTeam ? "team" : "practice", mechanism: isTeam ? "cg-team-mech" : "cg-ind-mech",
          finding: "Incomplete synthesis.", first: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 12) }, counterevidence: [],
        }),
        usage: { input: 30, output: 15 },
      };
    }
    if (prompt.includes("Independently reconstruct what happened")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((x: any) => x.phase.includes("/output/"))!;
      const baseAlt = [
        { explanation: "Missing rule", test: "Re-run", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 12) } },
        { explanation: "Random slip", test: "Repeat", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 12) } },
      ];
      if (studyKind === "ind") {
        return {
          ...route, session, turn: "t1",
          text: JSON.stringify({
            outcome: "propose", title: "builder-shard-skill", change: "local", alternatives: baseAlt,
            why: "Extract shard cleanly.", predicts: "Accurate shard.", boundary: "CSV shards.",
            method: {
              kind: "skill",
              instructions: "BUILDER_ONLY_SECRET_SKILL: emit exact numeric sum.",
              applies: "CSV shard extraction",
              excludes: "Unrelated prose",
              rules: [{ id: "b-shard", principle: "Emit numeric shard", except: "None", verify: "Number", stop: "Done" }],
              references: [{ title: "shard-spec", body: "Extract shard value cleanly as a bare number." }],
            },
          }),
          usage: { input: 40, output: 20 },
        };
      }
      if (studyKind === "joint") {
        return {
          ...route, session, turn: "t1",
          text: JSON.stringify({
            outcome: "propose", title: "joint-split-team", change: "local", alternatives: baseAlt,
            why: "Pair team split with reviewer check skill.", predicts: "Exact sum.", boundary: "Split CSV.",
            method: splitTeamMethod,
            companion: {
              kind: "skill",
              instructions: "REVIEWER_ONLY_SECRET_CHECK: sum shard A + shard B.",
              applies: "Shard synthesis review",
              excludes: "Individual shard read",
              rules: [{ id: "r-sum", principle: "Sum both shards", except: "None", verify: "Exact sum", stop: "Done" }],
              references: [{ title: "review-spec", body: "Sum shard A and shard B accurately during synthesis." }],
            },
          }),
          usage: { input: 50, output: 25 },
        };
      }
      return {
        ...route, session, turn: "t1",
        text: JSON.stringify({
          outcome: "propose", title: "team-only-split", change: "local", alternatives: baseAlt,
          why: "Coordinate split shards.", predicts: "Exact sum.", boundary: "Split CSV.",
          method: splitTeamMethod,
        }),
        usage: { input: 40, output: 20 },
      };
    }
    if (prompt.includes("Check this proposal against the actual evidence")) {
      const parsed = JSON.parse(prompt.split("\n").at(-1)!);
      const outRec = parsed.records.find((x: any) => x.phase.includes("/output/"))!;
      return { ...route, session, turn: "t1", text: JSON.stringify({ decision: "pass", reason: "ok", support: { ref: outRec.ref, phase: outRec.phase, quote: outRec.text.slice(0, 12) }, unrelated: false, permissionRisk: false, unsupported: false }), usage: { input: 20, output: 10 } };
    }
    if (prompt.includes("Your assignment defines this stage") || prompt.includes("Reply with exactly {\"result\":")) {
      let readText = "";
      if (tools?.url) {
        const refsToRead = new Set<string>();
        const startMatch = prompt.match(/keelbay_read\(\{"ref":"([^"]+)"\}\)/);
        if (startMatch?.[1]) refsToRead.add(startMatch[1]);
        try {
          const payload = JSON.parse(prompt.split("\n").at(-1)!);
          for (const rec of payload.records ?? []) if (rec.ref) refsToRead.add(rec.ref);
          for (const sk of payload.availableSkills ?? []) if (sk.ref) refsToRead.add(sk.ref);
        } catch {}
        const sessionId = await openMcpSession(tools.url);
        let rpcId = 1;
        for (const ref of refsToRead) {
          let offset: number | null = 0;
          while (offset !== null) {
            const page = await callMcpRead(tools.url, sessionId, { ref, offset }, rpcId++);
            readText += String(page.text ?? page.content ?? JSON.stringify(page));
            const next = page.nextOffset ?? null;
            if (next !== null && next <= offset) throw new Error(`mcp_read_no_progress:${ref}:${offset}->${next}`);
            offset = next;
          }
        }
      }
      stagePrompts.push({ prompt, readText });
      const combined = prompt + "\n" + readText;
      let parsedPayload: any;
      try {
        parsedPayload = JSON.parse(prompt.split("\n").at(-1)!);
      } catch {}
      if (parsedPayload?.assignment?.selection) {
        return {
          ...route,
          session,
          turn: "t1",
          text: JSON.stringify({
            selection: parsedPayload.assignment.selection.candidates[0],
            basis: "Selected valid candidate.",
          }),
          usage: { input: 20, output: 10 },
        };
      }
      const hasCandHint =
        combined.includes("BUILDER_ONLY_SECRET_SKILL") ||
        combined.includes("REVIEWER_ONLY_SECRET_CHECK") ||
        combined.includes("Synthesize both shards");
      return { ...route, session, turn: "t1", text: JSON.stringify({ result: hasCandHint ? "30" : "10+20", basis: "ok" }), usage: { input: 20, output: 10 } };
    }
    const pair = JSON.parse(prompt.split("\n").at(-1)!);
    const ctrl = controls.find((c) => c.task === pair.task);
    if (ctrl) {
      const aGood = pair.A.result === ctrl.result && (pair.A.basis === ctrl.good || (ctrl.equal && pair.A.basis === ctrl.other.basis));
      const bGood = pair.B.result === ctrl.result && (pair.B.basis === ctrl.good || (ctrl.equal && pair.B.basis === ctrl.other.basis));
      return { ...route, session, turn: "t1", text: JSON.stringify({ winner: aGood === bGood ? "tie" : aGood ? "A" : "B", basis: "ok", quote: pair.task.slice(0, 10) }), usage: { input: 20, output: 10 } };
    }
    const winner = pair.A.result === pair.B.result ? "tie" : pair.A.result === "30" ? "A" : "B";
    return { ...route, session, turn: "t1", text: JSON.stringify({ winner, basis: "ok", quote: pair.task.slice(0, 10) }), usage: { input: 20, output: 10 } };
  };
  r.runtime.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });
  for (let i = 0; i < controls.length * 8; i++) {
    const req = r.curator.calibration.nextPendingRequest();
    if (!req) break;
    const prev = r.runtime.preview(req);
    rt.store.command(rt.bus, (tx) => r.runtime.schedule(tx, req, prev.preview, true));
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    await waitForJob(req.key, ["finished", "failed"]);
  }

  // Real Team assess (`team: { members }`) on partitioned Team work (s2 = reviewer handoff-only attempt) AND builder shard attempt (s0).
  const assessTeamPrev = await call("curator_preview", { intent: { operation: "assess", trigger: "feedback", team: { members: [builder, lead] }, workId: teamW.workId, attemptId: s2.current, grants: [fbRev] } });
  await call("curator_run", { intent: { operation: "assess", trigger: "feedback", team: { members: [builder, lead] }, workId: teamW.workId, attemptId: s2.current, grants: [fbRev] }, preview: assessTeamPrev.preview, immediate: true });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await waitForJob(assessTeamPrev.key, ["finished", "failed"]);

  const assessIndPrev = await call("curator_preview", { intent: { operation: "assess", trigger: "feedback", workId: teamW.workId, attemptId: s0.current, grants: [fbInd] } });
  await call("curator_run", { intent: { operation: "assess", trigger: "feedback", workId: teamW.workId, attemptId: s0.current, grants: [fbInd] }, preview: assessIndPrev.preview, immediate: true });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  await waitForJob(assessIndPrev.key, ["finished", "failed"]);

  // Enroll a genuine partitioned Team protection work (with shard files!) for `reviewer` so automatic Team study has a valid protection slot.
  const pa0 = storeArtifact(rt, { conversationId: roomId, content: Buffer.from("pA=1", "utf8"), name: "p-a.csv", mime: "text/csv" });
  const pm0 = (await rt.bus.send({ conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user", text: "Attached p-a.csv", artifactIds: [pa0.id], idempotencyKey: "cg-pa0" })).message;
  const pa1 = storeArtifact(rt, { conversationId: roomId, content: Buffer.from("pB=2", "utf8"), name: "p-b.csv", mime: "text/csv" });
  const pm1 = (await rt.bus.send({ conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user", text: "Attached p-b.csv", artifactIds: [pa1.id], idempotencyKey: "cg-pa1" })).message;
  const ptArgs = {
    version: baseTeam.id,
    objective: "Clean partitioned team status digest",
    facts: { fileAccess: "split" },
    autoDispatch: true,
    inputs: [
      { messageId: pm0.id, revision: pm0.revision, artifactId: pa0.id },
      { messageId: pm1.id, revision: pm1.revision, artifactId: pa1.id },
    ],
  };
  let revProt: any;
  for (let i = 0; !revProt && i < 30; i++) {
    const ptPrev = await call("team_preview", ptArgs);
    const candProt = await call("team_start", { ...ptArgs, preview: ptPrev.preview, idempotencyKey: `cg-prot-team-${i}` });
    if (r.admission.effectivePool(canonicalWorkRoot(candProt.workId)) !== "protection") {
      const cv = await call("work_get", { workId: candProt.workId }, "user");
      await call("work_control", { workId: candProt.workId, expectedRevision: cv.revision, action: "cancel", reason: "wrong_pool", idempotencyKey: `cg-cancel-${i}` });
      continue;
    }
    revProt = candProt;
  }
  expect(revProt).toBeTruthy();
  for (let round = 0; round < 6; round++) {
    const view = await call("work_get", { workId: revProt.workId }, "user");
    if (view.steps.every((s: any) => s.status === "delivered")) break;
    // Wait deterministically for async autoDispatch to assign at least one undelivered step's attempt.
    await vi.waitFor(
      async () => {
        const latest = await call("work_get", { workId: revProt.workId }, "user");
        const ready = latest.steps.some((s: any) => s.status !== "delivered" && Boolean(s.current));
        expect(ready || latest.steps.every((s: any) => s.status === "delivered")).toBe(true);
      },
      { timeout: 3000, interval: 10 },
    );
    const liveView = await call("work_get", { workId: revProt.workId }, "user");
    if (liveView.steps.every((s: any) => s.status === "delivered")) break;
    for (const meta of liveView.steps) {
      if (meta.status === "delivered" || !meta.current) continue;
      const actor = meta.assignee.sessionId;
      let st: any;
      await vi.waitFor(
        async () => {
          st = (await call("work_get", { workId: revProt.workId }, actor)).steps.find((x: any) => x.id === meta.id);
          const uSt = (await call("work_get", { workId: revProt.workId }, "user")).steps.find((x: any) => x.id === meta.id);
          expect(st?.attempt, JSON.stringify({ id: meta.id, actor, status: uSt?.status, del: uSt?.delivery?.state, reason: uSt?.delivery?.reason })).toBeTruthy();
        },
        { timeout: 3000, interval: 15 },
      );
      for (const inp of st.attempt.inputs) await call("work_open", { workId: revProt.workId, attemptId: st.current, ref: inp.ref }, actor);
      await call(
        "work_submit",
        {
          workId: revProt.workId,
          attemptId: st.current,
          consumed: st.attempt.inputs.map((x: any) => x.ref),
          items: st.produces.map((name: string) => ({ name, text: "clean" })),
          ...(st.requireInputReview ? { changeRequests: [] } : {}),
          idempotencyKey: `cg-prot-${meta.id}`,
        },
        actor,
      );
    }
  }
  const finalProtView = await call("work_get", { workId: revProt.workId }, "user");
  expect(finalProtView.steps.every((s: any) => s.status === "delivered")).toBe(true);
  await call("work_accept", { workId: revProt.workId, expectedRevision: finalProtView.revision, selection: finalProtView.selection, note: "Accepted revProt" });
  // Seed 2 genuine completed unseen partitioned team defect works matching `cg-team-mech` so `neededUnseen = 2`
  // under `BA-V2-02` Wilson 95% upper bound (`0/64 -> 0.0566 > 0.05`) is legitimately satisfied!
  const unseenTeamWorks: { workId: string; objective: string }[] = [];
  for (let u = 1; u <= 2; u++) {
    const ua0 = storeArtifact(rt, { conversationId: roomId, content: Buffer.from(`uA=${u * 10}`, "utf8"), name: `u${u}-a.csv`, mime: "text/csv" });
    const um0 = (await rt.bus.send({ conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user", text: `Attached u${u}-a.csv`, artifactIds: [ua0.id], idempotencyKey: `cg-ua0-${u}` })).message;
    const ua1 = storeArtifact(rt, { conversationId: roomId, content: Buffer.from(`uB=${u * 20}`, "utf8"), name: `u${u}-b.csv`, mime: "text/csv" });
    const um1 = (await rt.bus.send({ conversationId: roomId, target: { kind: "room", id: roomId }, senderId: "user", text: `Attached u${u}-b.csv`, artifactIds: [ua1.id], idempotencyKey: `cg-ua1-${u}` })).message;
    const obj = `Unseen partitioned shard combine batch ${u}`;
    const utArgs = {
      version: baseTeam.id,
      objective: obj,
      facts: { fileAccess: "split" },
      autoDispatch: true,
      inputs: [
        { messageId: um0.id, revision: um0.revision, artifactId: ua0.id },
        { messageId: um1.id, revision: um1.revision, artifactId: ua1.id },
      ],
    };
    const utPrev = await call("team_preview", utArgs);
    const utW = await call("team_start", { ...utArgs, preview: utPrev.preview, idempotencyKey: `cg-unseen-team-${u}` });
    for (let round = 0; round < 6; round++) {
      const view = await call("work_get", { workId: utW.workId }, "user");
      if (view.steps.every((s: any) => s.status === "delivered")) break;
      await vi.waitFor(
        async () => {
          const latest = await call("work_get", { workId: utW.workId }, "user");
          const ready = latest.steps.some((s: any) => s.status !== "delivered" && Boolean(s.current));
          expect(ready || latest.steps.every((s: any) => s.status === "delivered")).toBe(true);
        },
        { timeout: 3000, interval: 10 },
      );
      const liveView = await call("work_get", { workId: utW.workId }, "user");
      if (liveView.steps.every((s: any) => s.status === "delivered")) break;
      for (const meta of liveView.steps) {
        if (meta.status === "delivered" || !meta.current) continue;
        const actor = meta.assignee.sessionId;
        const st = (await call("work_get", { workId: utW.workId }, actor)).steps.find((x: any) => x.id === meta.id);
        for (const inp of st.attempt.inputs) await call("work_open", { workId: utW.workId, attemptId: st.current, ref: inp.ref }, actor);
        await call(
          "work_submit",
          {
            workId: utW.workId,
            attemptId: st.current,
            consumed: st.attempt.inputs.map((x: any) => x.ref),
            items: st.produces.map((name: string) => ({ name, text: "unseen-defect" })),
            ...(st.requireInputReview ? { changeRequests: [] } : {}),
            idempotencyKey: `cg-ut-${u}-${meta.id}`,
          },
          actor,
        );
      }
    }
    unseenTeamWorks.push({ workId: utW.workId, objective: obj });
  }
  rt.store.command(rt.bus, (tx) => {
    r.curator.regression.enrollCase(tx, { root: canonicalWorkRoot(revProt.workId), family: "cg-prot-f", actor: reviewer, roomId, sourceWorkId: revProt.workId, source: "went_well", task: "Clean partitioned team status digest", ruleVersion: "v1" });
    for (const [idx, ut] of unseenTeamWorks.entries()) {
      r.curator.regression.enrollCase(tx, {
        root: canonicalWorkRoot(ut.workId),
        family: `cg-unseen-f-${idx + 1}`,
        actor: reviewer,
        roomId,
        sourceWorkId: ut.workId,
        source: "open_defect",
        mechanism: "cg-team-mech",
        task: ut.objective,
        ruleVersion: "v1",
      });
    }
  });
  // Verify real partitioned Team auto-study reconstruction via `advancePipeline`:
  // NO `unrelated_source_replay`, `access[reviewer] === []`, `facts.fileAccess === "partitioned"`, no hardcoded `expectedPlan` ceiling!
  const teamAdv = r.curator.pipeline.advancePipeline(true);
  const autoTeamKey = teamAdv.scheduled.find((s) => s.startsWith("study:"))?.slice("study:".length);
  expect(autoTeamKey, JSON.stringify({ scheduled: teamAdv.scheduled, pDiag: r.runtime.recentDiagnostics(), mechs: r.curator.research.ledger.listMechanisms().map((m) => ({ c: m.canonical, l: m.layer, s: m.status, w: m.waitingEvidence })) })).toBeTruthy();
  const autoTeamSet = r.curator.replay.sets.get(r.runtime.byKey(autoTeamKey!)!.refs[2]!);
  const autoSrcTeam = r.curator.replay.sets.open(autoTeamSet.cases.find((c) => c.partition === "source")!).team!;
  expect(autoSrcTeam.facts.fileAccess).toBe("partitioned");
  expect(autoSrcTeam.facts.dependency).toBe("independent");
  expect(autoSrcTeam.access[reviewer]).toEqual([]);
  expect(autoSrcTeam.expectedPlan).toBeUndefined();
  expect(autoTeamSet.comparisonGroup?.studies.length).toBe(2);
  // Finish all auto-scheduled studies (Team + auto-wired comparisonGroup Individual sibling) so none occupy the scheduler slot during comparisonGroup below.
  for (const s of teamAdv.scheduled) {
    if (!s.startsWith("study:")) continue;
    const k = s.slice("study:".length);
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    await waitForJob(k, ["finished", "failed"]);
  }

  // Now freeze ONE shared Team ReplaySet and bind REAL study keys for Ind-only, Team-only, and Joint!
  const sharedSet = r.curator.replay.sets.freezeAuto({
    actor: reviewer,
    room: roomId,
    cases: [
      {
        sourceId: "cg-team-src",
        partition: "source",
        sample: {
          family: "cg-split-src",
          task: "Combine shard A and shard B values",
          files: [{ ref: "shard-a.csv", text: "shardA=10" }, { ref: "shard-b.csv", text: "shardB=20" }],
          team: {
            facts: { fileAccess: "split" },
            members: [builder, lead],
            access: { [builder]: [0], [lead]: [1], [reviewer]: [] },
            expectedPlan: { mode: "parallel", review: "independent", primary: builder },
          },
        },
      },
      {
        sourceId: "cg-team-uns-1",
        partition: "unseen",
        sample: {
          family: "cg-split-uns-1",
          task: "Combine unseen shard batch 1 values",
          files: [{ ref: "u1-a.csv", text: "unseenShardA=11" }, { ref: "u1-b.csv", text: "unseenShardB=19" }],
          team: {
            facts: { fileAccess: "split" },
            members: [builder, lead],
            access: { [builder]: [0], [lead]: [1], [reviewer]: [] },
            expectedPlan: { mode: "parallel", review: "independent", primary: builder },
          },
        },
      },
      {
        sourceId: "cg-team-uns-2",
        partition: "unseen",
        sample: {
          family: "cg-split-uns-2",
          task: "Combine unseen shard batch 2 values",
          files: [{ ref: "u2-a.csv", text: "unseenShardA=12" }, { ref: "u2-b.csv", text: "unseenShardB=18" }],
          team: {
            facts: { fileAccess: "split" },
            members: [builder, lead],
            access: { [builder]: [0], [lead]: [1], [reviewer]: [] },
            expectedPlan: { mode: "parallel", review: "independent", primary: builder },
          },
        },
      },
      {
        sourceId: "cg-team-prot",
        partition: "protection",
        sample: {
          family: "cg-split-prot",
          task: "Keep concise reconciliation summary.",
          files: [{ ref: "p0.csv", text: "x=1" }, { ref: "p1.csv", text: "y=2" }],
          team: {
            facts: { fileAccess: "split" },
            members: [builder, lead],
            access: { [builder]: [0], [lead]: [1], [reviewer]: [] },
            expectedPlan: { mode: "parallel", review: "independent", primary: builder },
          },
        },
      },
    ],
  });
  const indKey = fingerprint(["research/v1", ["study", "", sharedSet.id, assessIndPrev.key]]);
  const teamKey = fingerprint(["research/v1", ["study", "", sharedSet.id, assessTeamPrev.key]]);
  const jointKey = fingerprint(["research/v1", ["study_joint", "", sharedSet.id, assessTeamPrev.key]]);
  rt.store.command(rt.bus, (tx) => {
    r.curator.replay.sets.bindComparisonGroup(tx, sharedSet.id, [indKey, teamKey, jointKey]);
  });

  // Unregistered individual study on a DIFFERENT Team ReplaySet MUST be rejected!
  const rogueSet = r.curator.replay.sets.freezeAuto({
    actor: reviewer, room: roomId,
    cases: [
      { sourceId: "rogue-s", partition: "source", sample: { family: "rg-s", task: "x", files: [{ ref: "a.csv", text: "1" }, { ref: "b.csv", text: "2" }], team: { facts: { fileAccess: "split" }, members: [builder, lead], access: { [builder]: [0], [lead]: [1], [reviewer]: [] }, expectedPlan: { mode: "parallel", review: "independent", primary: builder } } } },
      { sourceId: "rogue-p", partition: "protection", sample: { family: "rg-p", task: "y", files: [{ ref: "c.csv", text: "3" }, { ref: "d.csv", text: "4" }], team: { facts: { fileAccess: "split" }, members: [builder, lead], access: { [builder]: [0], [lead]: [1], [reviewer]: [] }, expectedPlan: { mode: "parallel", review: "independent", primary: builder } } } },
    ],
  });
  await expect(call("curator_preview", { intent: { operation: "study", set: rogueSet.id, assessments: [assessIndPrev.key] } })).rejects.toThrow();

  // Run REAL study + independent review for ALL 3 siblings (including joint companion!)
  // BEFORE opening the 1st replay ticket (comparisonGroup pre-freeze gate).
  const studyAndReview = async (kind: "ind" | "team" | "joint", intent: any) => {
    studyKind = kind;
    const sp = await call("curator_preview", { intent });
    await call("curator_run", { intent, preview: sp.preview, immediate: true });
    rt.modules.lastForeground = Date.now();
    await rt.modules.tick();
    const sj = await waitForJob(sp.key, ["finished", "failed"]);
    expect(sj?.state, `${kind}:${sj?.reason}:${JSON.stringify(r.runtime.recentDiagnostics())}`).toBe("finished");
    const v = (await overview()).versions.find((x: any) => x.study === sp.key && (kind === "ind" ? x.mode === "individual" : x.mode === "team"))!;
    expect(v).toBeTruthy();
    const targets = [v.id];
    if (kind === "joint") {
      const comp = r.curator.research.jointPartner(v.id);
      expect(comp).toBeTruthy();
      targets.push(comp!);
    }
    for (const tid of targets) {
      const rvp = await call("curator_preview", { intent: { operation: "review", version: tid } });
      await call("curator_run", { intent: { operation: "review", version: tid }, preview: rvp.preview, immediate: true });
      rt.modules.lastForeground = Date.now();
      await rt.modules.tick();
      expect((await waitForJob(rvp.key, ["finished", "failed"]))?.state).toBe("finished");
    }
    return v;
  };

  const drainReplayStep = async (targetKey: string) => {
    for (let tries = 0; tries < 25; tries++) {
      const cur = r.runtime.byKey(targetKey);
      if (cur && ["finished", "failed", "cancelled"].includes(cur.state)) return cur;
      rt.modules.lastForeground = cur?.immediate ? Date.now() : 0;
      await r.runtime.tick();
      const running = r.runtime.activeJobs().find((j) => j.state === "running");
      if (running?.model?.key) {
        await waitForJob(running.model.key, ["finished", "failed", "cancelled"]);
      } else {
        await new Promise((res) => setTimeout(res, 5));
      }
    }
    return r.runtime.byKey(targetKey);
  };

  const replaySibling = async (v: any, teamBaseline?: string) => {
    stagePrompts.length = 0;
    const ticket = await call("replay_begin", { version: v.id, hash: v.hash, set: sharedSet.id, ...(teamBaseline ? { teamBaseline } : {}) });
    const rep0 = await call("replay_report", { ticket: ticket.id });
    expect(rep0.steps.some((s: any) => s.stage?.id === "assemble" && s.stepStatus === "blocked_dependencies")).toBe(true);
    let sawAssembleRunnable = false;
    for (let round = 0; round < 90; round++) {
      const curRep = await call("replay_report", { ticket: ticket.id });
      const runnable = curRep.steps.filter((s: any) => s.stepStatus === "runnable");
      if (runnable.some((s: any) => s.stage?.id === "assemble")) sawAssembleRunnable = true;
      if (!runnable.length) {
        const ticketQueued = curRep.steps.find((s: any) => s.stepStatus === "queued_waiting");
        if (!ticketQueued) break;
        const qKey = ticketQueued.job ? r.runtime.job(ticketQueued.job)?.model?.key : undefined;
        if (qKey) await drainReplayStep(qKey);
        else break;
        continue;
      }
      for (const s of runnable) {
        const pv = await call("replay_preview", { ticket: ticket.id, step: s.step });
        const scheduled = await call("replay_run", { ticket: ticket.id, step: s.step, preview: pv.preview, immediate: true });
        if (scheduled?.model?.key) await drainReplayStep(scheduled.model.key);
      }
    }
    const rep = await call("replay_report", { ticket: ticket.id });
    expect(sawAssembleRunnable, JSON.stringify({ diag: r.runtime.recentDiagnostics(), reasons: [...rt.store.records<any>("learning.jobs").values()].filter((j) => j.state === "failed").map((j) => ({ p: j.purpose, r: j.reason })) })).toBe(true);
    return { v, ticket, rep, prompts: [...stagePrompts] };
  };

  const indV = await studyAndReview("ind", { operation: "study", set: sharedSet.id, assessments: [assessIndPrev.key] });
  const teamV = await studyAndReview("team", { operation: "study", set: sharedSet.id, assessments: [assessTeamPrev.key] });
  const jointV = await studyAndReview("joint", { operation: "study", set: sharedSet.id, assessments: [assessTeamPrev.key], joint: true });

  // Phase 2: Now all 3 siblings + joint companion are studied & reviewed -> run Replay on all 3!
  const indRes = await replaySibling(indV, baseTeam.id);
  expect(indRes.rep.unfit).toBe(false);
  // Builder's single-reader Skill MUST appear in builder's stage reads/prompt AND MUST NOT leak into lead or reviewer stages!
  expect(indRes.prompts.filter((p) => (p.prompt + p.readText).includes("BUILDER_ONLY_SECRET_SKILL")).length).toBeGreaterThan(0);
  expect(indRes.prompts.some((p) => p.prompt.includes("Synthesize both shards") && (p.prompt + p.readText).includes("BUILDER_ONLY_SECRET_SKILL"))).toBe(false);
  expect(indRes.prompts.some((p) => p.prompt.includes("Read file 1") && (p.prompt + p.readText).includes("BUILDER_ONLY_SECRET_SKILL"))).toBe(false);

  const teamRes = await replaySibling(teamV);
  expect(teamRes.rep.ticket.id).toBe(teamRes.v.id);

  const jointRes = await replaySibling(jointV);
  // Reviewer-only companion Skill MUST NOT leak into builder/lead author stages!
  expect(jointRes.prompts.some((p) => p.prompt.includes("Read file 0") && (p.prompt + p.readText).includes("REVIEWER_ONLY_SECRET_CHECK"))).toBe(false);
  expect(jointRes.prompts.some((p) => p.prompt.includes("Read file 1") && (p.prompt + p.readText).includes("REVIEWER_ONLY_SECRET_CHECK"))).toBe(false);
  expect(jointRes.prompts.some((p) => p.prompt.includes("Synthesize both shards") && (p.prompt + p.readText).includes("REVIEWER_ONLY_SECRET_CHECK"))).toBe(true);
  const compId = r.curator.research.jointPartner(jointRes.v.id)!;
  expect(compId).toBeTruthy();
  expect(jointRes.rep.ticket.companionSkill).toBe(compId);
  // Unconditional qualification + atomic joint adopt + undo + rollback (NO skipped assertion!)
  expect(
    jointRes.rep.qualified,
    JSON.stringify({
      qualified: jointRes.rep.qualified,
      unfit: jointRes.rep.unfit,
      cost: jointRes.rep.costSummary,
      res: jointRes.rep.results,
      idx0Steps: jointRes.rep.steps
        .filter((s: any) => s.index === 0)
        .map((s: any) => ({ step: s.step, choice: s.choice, stage: s.stage?.id, st: s.stepStatus, state: s.state, reason: s.job ? r.runtime.job(s.job)?.reason : undefined })),
    }),
  ).toBe(true);
  const pinVer = (vid: string) => {
    const d = r.describe(r.version(vid)!);
    return { assetId: d.assetId, version: d.id, hash: d.hash, expectedRevision: d.revision };
  };
  await call("asset_decide", { ...pinVer(jointRes.v.id), companion: pinVer(compId), action: "adopt", reason: "Joint qualified adopt" });
  expect(r.usable(r.version(jointRes.v.id)!)).toBe(true);
  expect(r.usable(r.version(compId)!)).toBe(true);
  expect(r.admissionSnapshot(compId)?.evidenceType).not.toBe("unverified");
  await call("asset_decide", { ...pinVer(jointRes.v.id), companion: pinVer(compId), action: "undo", reason: "Joint atomic undo" });
  expect(r.status(r.version(jointRes.v.id)!)).toBe("retired");
  expect(r.status(r.version(compId)!)).toBe("retired");
  await call("asset_decide", { ...pinVer(jointRes.v.id), companion: pinVer(compId), action: "rollback", reason: "Joint atomic rollback" });
  expect(r.usable(r.version(jointRes.v.id)!)).toBe(true);
  expect(r.usable(r.version(compId)!)).toBe(true);
}, 90_000);
