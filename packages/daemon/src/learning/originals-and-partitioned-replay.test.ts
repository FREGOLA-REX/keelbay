/**
 * Original reads, ranked continuation, calibration and partitioned replay.
 *
 * Strictly zero live external model calls (`KEELBAY_LIVE_AUTH_CALLS=0`), isolated temp `HOME`,
 * and zero production test exemptions. Verify the following contracts.
 * 1. 65-attachment 5-part ranked cursor full traversal (65/65 unique, real 5-part continuation, tampered cursor rejected).
 * 2. 32 KiB (32,768 B) 6-page Skill cross-endpoint complete read (`keelbay_read` + `keelbay_individual_assets`, byte-exact, 5-stage attribution).
 * 3. Active A/A `0/10 -> 3 wins` and `1/10 -> 4 wins` dual-repeat (`replayRepeats: 2`) full production lifecycle (study -> review -> 2x replay -> unknown-cost block -> adopt -> undo).
 * 4. Partitioned Team reconstruction dual-scenario control (`reviewer` without direct files `[]` vs with direct files `[0, 1]`, `handoffInOriginals === false`).
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storeArtifact } from "../artifacts.js";
import { serializeWithMcpBudget } from "../../../mcp/src/server.js";
import { controls } from "../modules/learning/calibration-library.js";
import { agreementNeeded, canonicalWorkRoot, wilson } from "../modules/learning/gain-gate.js";
import { defaultModelBindings } from "../modules/learning/model-roles.js";
import { encodePractice } from "../modules/learning/practice.js";
import type { Registry } from "../modules/learning/registry.js";
import { replayGraph } from "../modules/learning/replay-graph.js";
import {
  builder,
  call,
  configure,
  decide,
  def,
  grant,
  lead,
  reviewer,
  roomId,
  rt,
} from "../../__tests__/fixtures/learning.js";

let fakeHome: string;
beforeEach(() => {
  fakeHome = mkdtempSync(join(tmpdir(), "keelbay-originals-and-partitioned-replay-"));
  vi.stubEnv("HOME", fakeHome);
  vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
});
afterEach(() => {
  rmSync(fakeHome, { recursive: true, force: true });
});

const reg = () => rt.modules.service<Registry>("learning")!;

async function waitForJob(key: string, target: string[] = ["finished", "failed", "cancelled"], maxTries = 200) {
  for (let i = 0; i < maxTries; i++) {
    const j = reg().runtime.byKey(key);
    if (j && target.includes(j.state)) return j;
    await new Promise((r) => setTimeout(r, 5));
  }
  return reg().runtime.byKey(key);
}

// ---------------------------------------------------------------------------
// 1. 65-attachment 5-part ranked cursor full traversal
// ---------------------------------------------------------------------------
it("65-attachment ranked keelbay_search completes 65/65 with real 5-part continuation cursor, <=14336 B MCP pages, and rejects tampered transition cursor", async () => {
  expect(process.env.KEELBAY_LIVE_AUTH_CALLS).toBe("0");
  const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
  await configure({
    enabled: ["individual", "team", "memory"],
    dailySteps: 400,
    models: { bindings, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
  });
  reg().runtime.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });

  for (let i = 0; i < 65; i++) {
    const a = storeArtifact(rt, {
      conversationId: roomId,
      name: `audit-${i}.txt`,
      content: Buffer.from(`ledger reconciliation finance ${i} 财务对账数据`.repeat(110), "utf8"),
      mime: "text/plain",
    });
    await rt.bus.send({
      conversationId: roomId,
      target: { kind: "room", id: roomId },
      senderId: "user",
      text: `audit ${i}`,
      artifactIds: [a.id],
      idempotencyKey: `ret1-f-${i}`,
    });
  }

  const ids: string[] = [];
  const pages: [number, number, string[] | undefined][] = [];
  let cursor: string | undefined;
  let transitionCursor: string | undefined;
  do {
    const p = await call("search", {
      query: "ledger reconciliation finance",
      roomId,
      field: "attachmentText",
      limit: 30,
      ranked: true,
      ...(cursor ? { cursor } : {}),
    });
    const str = serializeWithMcpBudget("keelbay_search", p);
    const hits = JSON.parse(str).matches;
    ids.push(...hits.map((h: any) => h.messageId));
    cursor = p.nextCursor;
    const midParts = cursor?.split(".").slice(1, -1);
    pages.push([hits.length, Buffer.byteLength(str, "utf8"), midParts]);
    if (cursor) {
      const fullParts = cursor.split(".");
      if (fullParts.length === 5 && fullParts[2] === "0" && fullParts[3] === "0") {
        transitionCursor = cursor;
      }
    }
  } while (cursor && pages.length < 25);

  expect(ids).toHaveLength(65);
  expect(new Set(ids).size).toBe(65);
  expect(cursor).toBeFalsy();
  const sawFivePart = pages.some((v) => v[2]?.length === 3);
  expect(sawFivePart).toBe(true);
  expect(pages.every((v) => v[1] <= 14336)).toBe(true);

  // Tampering `windowStart > 0` on the real 5-part `rankIndex === 0` transition cursor MUST be rejected!
  expect(transitionCursor).toBeTruthy();
  const tampered = transitionCursor!.split(".");
  tampered[3] = "5";
  await expect(
    call("search", {
      query: "ledger reconciliation finance",
      roomId,
      field: "attachmentText",
      limit: 30,
      ranked: true,
      cursor: tampered.join("."),
    }),
  ).rejects.toThrow("stale_cursor");
});

// ---------------------------------------------------------------------------
// 2. 32 KiB (32,768 B) 6-page Skill cross-endpoint complete read
// ---------------------------------------------------------------------------
it("32 KiB (32,768 B) 6-page Skill cross-endpoint complete read via keelbay_read + keelbay_individual_assets with incomplete_original gate & 5-stage attribution", async () => {
  expect(process.env.KEELBAY_LIVE_AUTH_CALLS).toBe("0");
  await configure({ enabled: ["memory", "individual", "team"] });
  const uniqueExcludeToken = "EXCLUDE_ONLY_TOKEN_Z991";
  const longExcludes =
    `Do NOT apply when caller explicitly requests in-place mutation or ${uniqueExcludeToken} legacy streaming mode. ` +
    "禁止在调用方明确要求原地修改、自定义异常类型、或严格保留旧协议输出时强行套用本技能。";
  const refs = Array.from({ length: 12 }, (_, i) => ({
    title: `reference-section-${i + 1}`,
    body: "中文🧪".repeat(250),
  }));
  const skillMethod = {
    kind: "skill" as const,
    instructions: "Follow every domain rule and verify all references before replying.",
    applies: "Whenever auditing structured ledgers or immutable snapshot contracts in TypeScript/ESM.",
    excludes: longExcludes,
    rules: [{ id: "immutable-out", principle: "Return frozen copies.", except: "In-place request.", verify: "isFrozen", stop: "Done." }],
    references: refs,
  };
  let padding = 32768 - Buffer.byteLength(JSON.stringify(skillMethod), "utf8");
  for (const r of refs) {
    const n = Math.min(2048 - r.body.length, padding);
    r.body += "z".repeat(n);
    padding -= n;
  }
  expect(padding).toBe(0);
  const encoded = encodePractice(rt.modules, skillMethod, [builder]);
  expect(Buffer.byteLength(encoded, "utf8")).toBe(32768);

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

  const w = await call("work_start", {
    roomId,
    assignee: builder,
    objective: "Perform ledger audit structured snapshot check",
    requiredItems: ["report"],
    effect: "local",
    idempotencyKey: "ret2-skill-w1",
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
        idempotencyKey: "ret2-sub-premature",
      },
      builder,
    ),
  ).rejects.toThrow("incomplete_original");

  // Page 0 via session-level `keelbay_read`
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
        idempotencyKey: "ret2-sub-partial",
      },
      builder,
    ),
  ).rejects.toThrow("incomplete_original");

  // Bogus `origin.assignment` MUST fail-closed.
  expect(() =>
    rt.modules.call(builder, "keelbay_read", { ref: "skill:" + created.id, offset: 0 }, undefined, {
      id: "turn-bogus",
      assignment: "att_nonexistent_xyz",
    }),
  ).toThrow("unavailable");

  // Remaining pages via `keelbay_individual_assets` verifying contiguous `byteStart` across all 6 pages!
  let nextOff: number | null = p0.nextOffset;
  let totalRead: string = p0.text;
  let nPages = 1;
  let lastCov: string = p0.coverage;
  while (nextOff !== null) {
    const res = (await rt.modules.call(builder, "keelbay_individual_assets", {
      workId: w.workId,
      attemptId: w.attemptId,
      query: "",
      version: created.id,
      offset: nextOff,
    })) as any;
    expect(res.entries[0].skillPage.ref).toBe("skill:" + created.id);
    expect(res.entries[0].skillPage.byteStart).toBe(Buffer.byteLength(totalRead, "utf8"));
    totalRead += res.entries[0].content;
    nPages++;
    lastCov = res.entries[0].skillPage.coverage;
    nextOff = res.nextOffset;
  }

  expect(nPages).toBe(6);
  expect(Buffer.byteLength(totalRead, "utf8")).toBe(32768);
  expect(totalRead).toBe(reg().version(created.id)!.content);
  expect(JSON.parse(totalRead)).toEqual(JSON.parse(encoded));
  expect(lastCov).toBe("complete");

  await call(
    "work_submit",
    {
      workId: w.workId,
      attemptId: w.attemptId,
      items: [{ name: "report", text: "Complete verified report." }],
      usedResources: [created.id],
      idempotencyKey: "ret2-sub-complete",
    },
    builder,
  );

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

// ---------------------------------------------------------------------------
// 3. Active A/A 0/10 -> 3 wins & 1/10 -> 4 wins dual-repeat (`replayRepeats: 2`) full production lifecycle
// ---------------------------------------------------------------------------
for (const miss of [0, 1] as const) {
  it(
    `active A/A (${miss}/10 false-better -> ${3 + miss} agreeing wins), dual-repeat (replayRepeats=2) full production lifecycle, unknown-cost block, adopt & undo`,
    async () => {
      expect(process.env.KEELBAY_LIVE_AUTH_CALLS).toBe("0");
      const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
      await configure({
        enabled: ["memory", "individual", "team"],
        autoCapture: true,
        dailySteps: 800,
        replayRepeats: 2,
        idleSeconds: 90,
        paused: false,
        models: { bindings, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
      });

      const w0 = wilson(0, 10)[1];
      const w1 = wilson(1, 10)[1];
      expect(agreementNeeded(w0, 3)).toBe(3);
      expect(agreementNeeded(w1, 3)).toBeNull();
      expect(agreementNeeded(w1, 4)).toBe(4);

      let seq = 0;
      (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
        authorize("acct_ag_ret3");
        const session = `s_ret3_${miss}_${++seq}`;
        if (prompt.includes("Classify whether the latest user message is feedback")) {
          return { ...route, session, turn: "t1", text: JSON.stringify({ kind: "none", reason: "controlled" }), usage: { input: 10, output: 5 } };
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
              hard: 2, align: 0, eff: 0, proc: 0, cause: "practice", mechanism: "missing-checksum-header",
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
        if (prompt.includes('Reply with exactly {"result":')) {
          const payload = JSON.parse(prompt.split("\n").at(-1)!);
          const hasMethod = Boolean(payload.method);
          return {
            ...route, session, turn: "t1",
            text: JSON.stringify({
              result: hasMethod ? "OK-WITH-CHECKSUM" : "OK-PLAIN",
              basis: hasMethod ? "Included SHA-256 checksum header." : "No checksum header.",
            }),
            usage: { input: 40, output: 15 },
          };
        }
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

      // Qualify synthetic calibration via real Background loop
      for (let i = 0; i < controls.length * 8; i++) {
        const req = reg().curator.calibration.nextPendingRequest();
        if (!req) break;
        const prev = reg().runtime.preview(req);
        rt.store.command(rt.bus, (tx) => reg().runtime.schedule(tx, req, prev.preview, true));
        rt.modules.lastForeground = Date.now();
        await rt.modules.tick();
        await waitForJob(req.key, ["finished", "failed"]);
      }
      expect(reg().curator.calibration.report().qualified).toBe(true);

      // Accumulate 10 qualified accepted `real_calibration`-pool Works (strictly disjoint from protection pool).
      const activeManifest = reg().curator.calibration.report().manifest;
      const aaWorks: string[] = [];
      for (let i = 0; aaWorks.length < 10 && i < 80; i++) {
        const aw = await call("work_start", {
          roomId, assignee: builder, objective: `Clean accepted baseline status ${miss}-${i}`,
          requiredItems: ["report"], effect: "local", idempotencyKey: `ret3-aa-${miss}-${i}`,
        });
        if (reg().admission.effectivePool(canonicalWorkRoot(aw.workId)) !== "real_calibration") {
          const cv = await call("work_get", { workId: aw.workId }, "user");
          await call("work_control", {
            workId: aw.workId, expectedRevision: cv.revision, action: "cancel", reason: "wrong_pool", idempotencyKey: `ret3-aac-${miss}-${i}`,
          });
          continue;
        }
        await call(
          "work_submit",
          { workId: aw.workId, attemptId: aw.attemptId, items: [{ name: "report", text: `Clean deliverable ${i}` }], idempotencyKey: `ret3-aas-${miss}-${i}` },
          builder,
        );
        const av = await call("work_get", { workId: aw.workId });
        await call("work_accept", {
          workId: aw.workId, expectedRevision: av.revision, attemptIds: [aw.attemptId], note: "Verified clean", idempotencyKey: `ret3-aaa-${miss}-${i}`,
        });
        aaWorks.push(aw.workId);
      }
      expect(aaWorks).toHaveLength(10);

      rt.store.command(rt.bus, (tx) => {
        for (let i = 0; i < 10; i++) {
          reg().curator.calibration.recordRealReading(tx, {
            kind: "real_aa",
            id: `aa-${miss}-${i}/aa`,
            workId: aaWorks[i]!,
            manifest: activeManifest,
            shortfall: "sf",
            shortfallVerdict: i === 9 && miss === 1 ? "B" : "tie",
            protectionVerdict: "tie",
            calledFixed: i === 9 && miss === 1,
            calledWorse: false,
            at: new Date().toISOString(),
          });
        }
      });
      const realCal = reg().curator.calibration.realCalibration(1);
      expect(realCal.realAA.barActive).toBe(true);
      expect(realCal.realAA.n).toBe(10);

      const makeDefect = async (idx: number, tag: string) => {
        const w = await call("work_start", {
          roomId, assignee: builder, objective: `${tag} export batch ${miss}-${idx}`,
          requiredItems: ["export"], effect: "local", idempotencyKey: `ret3-dw-${miss}-${tag}-${idx}`,
        });
        await call(
          "work_submit",
          { workId: w.workId, attemptId: w.attemptId, items: [{ name: "export", text: `Batch ${tag} ${idx} missing metadata.` }], idempotencyKey: `ret3-ds-${miss}-${tag}-${idx}` },
          builder,
        );
        const fb = await grant(await def(`Fix batch ${tag} ${miss}-${idx}!`), builder);
        const intent = { operation: "assess" as const, trigger: "feedback" as const, workId: w.workId, attemptId: w.attemptId, grants: [fb] };
        const ap = await call("curator_preview", { intent });
        await call("curator_run", { intent, preview: ap.preview, immediate: true });
        rt.modules.lastForeground = Date.now();
        await rt.modules.tick();
        const job = await waitForJob(ap.key, ["finished", "failed"]);
        expect(job?.state).toBe("finished");
        return w;
      };

      const needed = 3 + miss;
      const works = [];
      for (let i = 0; i <= needed; i++) works.push(await makeDefect(i + 1, "AuditHdr"));

      // Now create and accept 1 qualified `protection`-pool Work so production `syncAcceptedProtections()`
      // enrolls it automatically inside `advancePipeline(true)`!
      let protW: any;
      for (let i = 0; !protW && i < 40; i++) {
        const pw = await call("work_start", {
          roomId, assignee: builder, objective: `Clean weekly status summary report ${miss}-${i}`,
          requiredItems: ["report"], effect: "local", idempotencyKey: `ret3-pw-${miss}-${i}`,
        });
        if (reg().admission.effectivePool(canonicalWorkRoot(pw.workId)) !== "protection") {
          const cv = await call("work_get", { workId: pw.workId }, "user");
          await call("work_control", {
            workId: pw.workId, expectedRevision: cv.revision, action: "cancel", reason: "wrong_pool", idempotencyKey: `ret3-pwc-${miss}-${i}`,
          });
          continue;
        }
        await call(
          "work_submit",
          { workId: pw.workId, attemptId: pw.attemptId, items: [{ name: "report", text: "Clean weekly summary." }], idempotencyKey: `ret3-pws-${miss}-${i}` },
          builder,
        );
        const pv = await call("work_get", { workId: pw.workId });
        await call("work_accept", {
          workId: pw.workId, expectedRevision: pv.revision, attemptIds: [pw.attemptId], note: "Accepted clean report", idempotencyKey: `ret3-pwa-${miss}-${i}`,
        });
        protW = pw;
      }
      expect(protW).toBeTruthy();

      const p = reg().curator.pipeline;
      const first = p.advancePipeline(true);
      const studyKey = first.scheduled.find((s) => s.startsWith("study:"))?.slice("study:".length);
      expect(studyKey).toBeTruthy();

      const replay = reg().curator.replay;
      const set = replay.sets.get(reg().runtime.byKey(studyKey!)!.refs[2]!);
      const roots = works.map((w) => canonicalWorkRoot(w.workId));
      const held = set.cases.filter((c) => c.partition === "unseen");
      expect(held.filter((c) => roots.includes(c.root))).toHaveLength(needed);

      // Run full production study -> review -> dual-repeat (`replayRepeats: 2`) replay loop!
      for (let round = 0; round < 160; round++) {
        rt.modules.lastForeground = 0;
        await rt.modules.tick();
        const running = reg().runtime.activeJobs().find((j) => j.state === "running");
        if (running) await waitForJob(running.model!.key, ["finished", "failed", "cancelled"]);
        const act = p.advancePipeline(true);
        if (!act.scheduled.length && !reg().runtime.activeJobs().length) break;
      }

      const v = reg().curator.research.getDraft(studyKey!)?.version;
      expect(v).toBeTruthy();
      const rep = replay.report(v!);
      expect(rep.qualified).toBe(true);
      expect(rep.agreementNeeded).toBe(needed);
      expect(rep.repeats).toBe(2);
      expect(rep.costSummary.costPassed).toBe(true);

      // Verify unknown-cost hard-blocking on BOTH `base` and `candidate` sides!
      const bg = reg().runtime;
      const normalJobsByKey = bg.jobsByKey.bind(bg);
      for (const side of ["base", "candidate"] as const) {
        const stepRow = rep.steps.find((x: any) => x.choice === side)!;
        const j = bg.job(stepRow.job!)!;
        (bg as any).jobsByKey = (key: string) =>
          key !== j.model!.key
            ? normalJobsByKey(key)
            : [{ ...j, state: "failed", model: { ...j.model, charge: "unknown", receipt: undefined } }, j];
        try {
          const rr = replay.report(v!);
          expect(rr.costSummary.costPassed).toBe(false);
          expect(rr.costSummary.costStatus).toBe("unverified_unknown_cost");
        } finally {
          (bg as any).jobsByKey = normalJobsByKey;
        }
      }

      // Full adopt -> usable=true -> undo -> usable=false lifecycle!
      await decide(v!, "adopt");
      expect(reg().usable(reg().version(v!)!)).toBe(true);
      await decide(v!, "undo");
      expect(reg().usable(reg().version(v!)!)).toBe(false);
    },
    45000,
  );
}

// ---------------------------------------------------------------------------
// 4. Partitioned Team reconstruction dual-scenario control (withFiles = false | true)
// ---------------------------------------------------------------------------
for (const withFiles of [false, true] as const) {
  it(`partitioned Team reconstruction with reviewer direct files=${withFiles} enforces handoffInOriginals===false and exact per-role access`, async () => {
    expect(process.env.KEELBAY_LIVE_AUTH_CALLS).toBe("0");
    await rt.bus.updateRoomPolicy({ conversationId: roomId, agentMessagesPerMinute: 200, maxWakeupsPerTrace: 200 });
    const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
    await configure({
      enabled: ["individual", "team", "memory"],
      autoCapture: true,
      dailySteps: 400,
      idleSeconds: 90,
      models: { bindings, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
    });
    reg().runtime.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });

    let seq = 0;
    const twoAuthors = async (tag: string, revHasFiles: boolean) => {
      const uploads = ["left", "right"].map((s, i) =>
        storeArtifact(rt, {
          conversationId: roomId,
          content: Buffer.from(`${tag}-value-${i}`, "utf8"),
          name: `${tag}${s}.txt`,
          mime: "text/plain",
        }),
      );
      const { message } = await rt.bus.send({
        conversationId: roomId,
        target: { kind: "room", id: roomId },
        senderId: "user",
        text: `Sources ${tag}`,
        artifactIds: uploads.map((a) => a.id),
        idempotencyKey: `${tag}-files-${withFiles}`,
      });
      const inputs = uploads.map((a) => ({ messageId: message.id, revision: message.revision, artifactId: a.id }));
      const steps: any[] = [builder, lead].map((assignee, i) => ({
        id: `part${i}`,
        title: "Read file",
        effect: "local",
        assignee,
        sources: [inputs[i]],
        produces: ["answer"],
      }));
      steps.push({
        id: "sign",
        title: "Review the results",
        assignee: reviewer,
        effect: "local",
        produces: ["answer"],
        ...(revHasFiles ? { sources: inputs } : {}),
        inputs: steps.map((s) => ({ stepId: s.id, item: "answer" })),
      });
      const objective = `Combine the following authorized amounts ${tag}`;
      const { workId } = await call("plan_set", {
        roomId,
        objective,
        autoDispatch: true,
        steps,
        idempotencyKey: `${tag}-plan-${withFiles}`,
      });
      let attemptId = "";
      for (const [i, actor] of [builder, lead, reviewer].entries()) {
        let s: any;
        await vi.waitFor(
          async () => {
            s = (await call("work_get", { workId }, actor)).steps.find((p: any) => p.id === steps[i].id);
            const uStep = (await call("work_get", { workId }, "user")).steps.find((p: any) => p.id === steps[i].id);
            expect(s?.current && s?.attempt, JSON.stringify({ tag, i, actor, status: uStep?.status, del: uStep?.delivery?.state })).toBeTruthy();
          },
          { timeout: 5000, interval: 15 },
        );
        attemptId = s.current;
        for (const e of s.attempt.inputs) {
          await call("work_open", { workId, attemptId, ref: e.ref, format: "text" }, actor);
        }
        await call(
          "work_submit",
          {
            workId,
            attemptId,
            consumed: s.attempt.inputs.map((v: any) => v.ref),
            items: [{ name: "answer", text: `${tag} outcome ${i}` }],
            idempotencyKey: `${tag}-sub-${withFiles}-${i}`,
          },
          actor,
        );
      }
      return { workId, attemptId, objective };
    };

    // Pick a protection-pool partitioned Team Work (cancel any non-protection trial cleanly).
    let prot: { workId: string; attemptId: string; objective: string } | undefined;
    for (let i = 0; !prot && i < 30; i++) {
      const cand = await twoAuthors(`protection-${i}`, withFiles);
      if (reg().admission.effectivePool(canonicalWorkRoot(cand.workId)) === "protection") {
        prot = cand;
      } else {
        const cv = await call("work_get", { workId: cand.workId }, "user");
        await call("work_control", {
          workId: cand.workId, expectedRevision: cv.revision, action: "cancel", reason: "wrong_pool", idempotencyKey: `ret4-c-${withFiles}-${i}`,
        });
      }
    }
    expect(prot).toBeTruthy();

    const w = await twoAuthors("source", withFiles);
    const fbGrant = await grant(await def(`The actual output is incorrect. Audit the omission. ${withFiles}`), reviewer);
    const intent = {
      operation: "assess" as const,
      trigger: "feedback" as const,
      workId: w.workId,
      attemptId: w.attemptId,
      grants: [fbGrant],
      team: { members: [builder, lead] },
    };
    (reg().runtime as any).execute = async ({ route, prompt, authorize }: any) => {
      authorize("offline_ret4");
      const session = `ret4_ma_${++seq}`;
      if (prompt.includes("Classify whether the latest user message is feedback")) {
        return { ...route, session, turn: "t1", text: JSON.stringify({ kind: "none", reason: "controlled" }), usage: { input: 5, output: 3 } };
      }
      if (!prompt.includes("Audit a completed task")) throw new Error("only mocked assessment");
      const p = JSON.parse(prompt.split("\n").at(-1)!);
      const o = p.records.find((r: any) => r.phase.includes("/output/"))!;
      return {
        ...route,
        session,
        turn: "t1",
        text: JSON.stringify({
          hard: 2, align: 0, eff: 0, proc: 0, cause: "team", mechanism: "split-underdelivery",
          finding: "Observed error",
          first: { ref: o.ref, phase: o.phase, quote: o.text },
          counterevidence: [],
        }),
        usage: { input: 10, output: 10 },
      };
    };
    const prev = await call("curator_preview", { intent });
    await call("curator_run", { intent, preview: prev.preview, immediate: true });
    rt.modules.lastForeground = Date.now();
    await rt.modules.tick();
    const job = await waitForJob(prev.key, ["finished", "failed", "cancelled"]);
    expect(job?.state, job?.reason).toBe("finished");

    // Enroll protection case after assess finishes so advancePipeline(true) opens the Team study deterministically.
    const protView = await call("work_get", { workId: prot!.workId }, "user");
    await call("work_accept", { workId: prot!.workId, expectedRevision: protView.revision, selection: protView.selection, note: "Accepted partitioned team protection work" });
    rt.store.command(rt.bus, (tx) => {
      reg().curator.regression.enrollCase(tx, {
        root: canonicalWorkRoot(prot!.workId),
        family: "clean",
        actor: reviewer,
        roomId,
        sourceWorkId: prot!.workId,
        source: "went_well",
        task: prot!.objective,
        ruleVersion: "v1",
      });
    });

    const p = reg().curator.pipeline;
    const result = p.advancePipeline(true);
    expect(result.scheduled.some((s) => s.startsWith("study:"))).toBe(true);

    const sets = reg().curator.replay.sets;
    const rows = sets.allSlots().map((r) => {
      const s = sets.open(r);
      return {
        partition: r.partition,
        files: s.files?.length,
        handoffInOriginals: s.files?.some((f) => f.text.includes(" outcome ")) ?? false,
        access: s.team?.access,
        actors: replayGraph(reg(), s, r.actor).stages.map((z) => z.actor),
      };
    });
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.handoffInOriginals).toBe(false);
      expect(r.files).toBe(2);
      expect(r.access).toEqual({
        [builder]: [0],
        [lead]: [1],
        [reviewer]: withFiles ? [0, 1] : [],
      });
    }
  });
}
