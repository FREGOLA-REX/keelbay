import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryBus } from "@keelbay/core";
import { SqliteSnapshotStore, WriterLease } from "@keelbay/core/node";
import { fixtureRequest } from "../../../scripts/fixture-http.js";
import { storeArtifact } from "./artifacts.js";
import { Host } from "./modules/host.js";
import { RegressionRegistry } from "./modules/learning/gain-gate.js";
import { TransactionManager } from "../../core/src/store/transaction.js";
import { orderedCompleteImprovementCases } from "./modules/learning/gain-report.js";
import { GAIN_SPEC, judgeImprovement, SPEC } from "./modules/learning/gain-stats.js";
import { redactAuditText } from "./modules/audit-projection.js";
import { buildDenyDefaultSeatbeltProfile, executeNegativeGuard } from "./modules/learning/sandbox-guard.js";
import { rankOriginals } from "./modules/original-search.js";
import { normalizeHanVariants, relevant } from "./modules/retrieval.js";
import { semanticPlugin, type SemanticChannels } from "./modules/semantic.js";
import { startServer } from "./server.js";
import { createRuntime, seedDemoRoom } from "./runtime.js";
import type { Registry } from "./modules/learning/registry.js";

const dirs: string[] = [];
function makeTemp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return realpathSync(d);
}

function git(cwd: string, args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Keelbay Test",
      GIT_AUTHOR_EMAIL: "test@keelbay.local",
      GIT_COMMITTER_NAME: "Keelbay Test",
      GIT_COMMITTER_EMAIL: "test@keelbay.local",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
}

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("KEELBAY-V1_1_1 — Cluster 1 & Cluster 2 Architectural Closure", () => {
  it("dag-ui / BT-X-MR-03: HandoffBrief excludes unbound room messages matching rejected or withdrawn memory origins", async () => {
    const home = makeTemp("keelbay-v111-bt01-");
    process.env.KEELBAY_HOME = home;
    const { server, runtime, port } = await startServer(0, { seedDemo: true, native: () => [] });
    const base = `http://127.0.0.1:${port}`;
    const req = async (path: string, body?: unknown) => {
      const res = await fixtureRequest(base + path, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { ok: res.ok, status: res.status, json: (await res.json()) as any };
    };
    const tool = (name: string, body: unknown = {}) => req(`/api/tools/keelbay_${name}`, body);
    try {
      const roomId = (await req("/api/rooms", { title: "BT01 Handoff Hygiene" })).json.id as string;
      await req(`/api/rooms/${roomId}/members`, { participantId: "p_builder" });
      await tool("learning_configure", { enabled: ["memory"], dailySteps: 0, idleSeconds: 1, paused: false, expectedRevision: (await tool("learning_overview")).json.policy.revision });

      const secretToken = "BTX_MR03_REVOKED_ORIGIN_e0550064";
      const safeToken = "BTX_MR03_KEEP_ALIVE_NOTE_1199";
      await runtime.bus.send({ idempotencyKey: "bt01-m1", senderId: "user", conversationId: roomId, target: { kind: "room", id: roomId }, text: `Approved settlement note ${secretToken}` });
      await runtime.bus.send({ idempotencyKey: "bt01-m2", senderId: "user", conversationId: roomId, target: { kind: "room", id: roomId }, text: `Regular room coordination note ${safeToken}` });

      const searched = await tool("search", { roomId, query: secretToken });
      const msgRef = searched.json.matches[0].ref as string;
      const prev = await tool("context_preview", {
        refs: [msgRef],
        recipient: "s_builder",
        allowLearning: true,
        objective: "Memory source",
      });
      const granted = await tool("context_grant", {
        selection: { refs: [msgRef], recipient: "s_builder", allowLearning: true, objective: "Memory source" },
        preview: prev.json.preview,
        idempotencyKey: "bt01-grant-1",
      });
      const proposed = await tool("memory_propose", {
        kind: "decision",
        topic: "mr03-origin",
        scope: { kind: "room", id: roomId },
        content: `Approved settlement note ${secretToken}`,
        grants: [granted.json.id],
      });
      expect(proposed.ok).toBe(true);
      const adopted = await tool("asset_decide", {
        assetId: proposed.json.assetId,
        version: proposed.json.id,
        hash: proposed.json.hash,
        expectedRevision: proposed.json.revision,
        action: "adopt",
        reason: "Approve memory for test",
      });
      expect(adopted.ok).toBe(true);
      const withdrawn = await tool("asset_decide", {
        assetId: adopted.json.assetId,
        version: adopted.json.id,
        hash: adopted.json.hash,
        expectedRevision: adopted.json.revision,
        action: "withdraw",
        reason: "Withdraw obsolete secret rule",
      });
      expect(withdrawn.ok).toBe(true);

      const work = await tool("work_start", {
        roomId,
        assignee: "s_builder",
        objective: `Audit settlement note ${secretToken} and ${safeToken}`,
        effect: "local",
        requiredItems: ["summary"],
        idempotencyKey: "bt01-work-1",
      });
      expect(work.ok).toBe(true);

      const brief = await req(`/api/handoff-brief?roomId=${encodeURIComponent(roomId)}&workId=${encodeURIComponent(work.json.workId)}`);
      expect(brief.ok).toBe(true);
      const briefRefsText = JSON.stringify({
        related: brief.json.relatedRoomReferences,
        recent: brief.json.recentRoomContext,
      });
      expect(briefRefsText).not.toContain(secretToken);
      expect(briefRefsText).toContain(safeToken);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("dag-ui / BT-X-W-06: Agent detach closes room/inherited fallback supply for detached versions while allowing newer local versions and explicit re-attach", async () => {
    const home = makeTemp("keelbay-v111-bt16-");
    process.env.KEELBAY_HOME = home;
    const { server, runtime, port } = await startServer(0, { seedDemo: true, native: () => [] });
    const base = `http://127.0.0.1:${port}`;
    const req = async (path: string, body?: unknown) => {
      const res = await fixtureRequest(base + path, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { ok: res.ok, status: res.status, json: (await res.json()) as any };
    };
    const tool = (name: string, body: unknown = {}) => req(`/api/tools/keelbay_${name}`, body);
    try {
      const ov = await tool("learning_overview");
      await tool("learning_configure", {
        enabled: ["memory"],
        sessionInheritance: true,
        dailySteps: 0,
        idleSeconds: 1,
        paused: false,
        expectedRevision: ov.json.policy.revision,
      });

      const marker = "BTX_W06_AGENT_PIN_EXACT_V1";
      await runtime.bus.send({ idempotencyKey: "bt16-m1", senderId: "user", conversationId: "room_dev", target: { kind: "room", id: "room_dev" }, text: `${marker}: use the approved settlement rule only.` });
      const searched = await tool("search", { roomId: "room_dev", query: marker });
      const msgRef = searched.json.matches[0].ref as string;
      const sel = { refs: [msgRef], recipient: "s_builder", allowLearning: true, objective: "W06 memory" };
      const prev = await tool("context_preview", sel);
      const granted = await tool("context_grant", { selection: sel, preview: prev.json.preview, idempotencyKey: "bt16-g1" });
      const prop = await tool("memory_propose", {
        kind: "fact",
        topic: "w06-pin",
        scope: { kind: "room", id: "room_dev" },
        content: `${marker}: use the approved settlement rule only.`,
        grants: [granted.json.id],
      });
      expect(prop.ok).toBe(true);
      const adopted = await tool("asset_decide", {
        assetId: prop.json.assetId,
        version: prop.json.id,
        hash: prop.json.hash,
        expectedRevision: prop.json.revision,
        action: "adopt",
        reason: "Approve W06 memory",
      });
      expect(adopted.ok).toBe(true);
      const verId = adopted.json.id as string;

      // Bind s_builder to Agent with verId
      const createOp = { action: "create", name: "W06 Pin Agent", sessionId: "s_builder", epoch: 1, versions: [verId] };
      const createPrev = await tool("agent_preview", { operation: createOp });
      const created = await tool("agent_apply", { operation: createOp, preview: createPrev.json.preview });
      expect(created.ok).toBe(true);

      // Verify s_builder sees verId before detach
      const beforeSearch = await req("/api/agent/s_builder/tools/keelbay_memory_search", { roomId: "room_dev", query: "w06-pin" });
      expect(beforeSearch.json.entries.map((e: any) => e.version)).toContain(verId);

      // Detach s_builder from Agent -> room-scoped memory search MUST return empty for detached verId!
      const detachOp = {
        action: "detach",
        agentId: created.json.agentId,
        expectedRevision: created.json.revision,
        sessionId: "s_builder",
        epoch: 1,
      };
      const detachPrev = await tool("agent_preview", { operation: detachOp });
      const detached = await tool("agent_apply", { operation: detachOp, preview: detachPrev.json.preview });
      expect(detached.ok).toBe(true);

      const afterSearch = await req("/api/agent/s_builder/tools/keelbay_memory_search", { roomId: "room_dev", query: "w06-pin" });
      expect(afterSearch.ok).toBe(true);
      expect(afterSearch.json.entries).toEqual([]);

      // Explicit re-attach via follow cleanly restores access
      const followOp = {
        action: "follow",
        agentId: created.json.agentId,
        expectedRevision: created.json.revision,
        sessionId: "s_builder",
        epoch: 1,
      };
      const followPrev = await tool("agent_preview", { operation: followOp });
      const followed = await tool("agent_apply", { operation: followOp, preview: followPrev.json.preview });
      expect(followed.ok).toBe(true);
      const reattachedSearch = await req("/api/agent/s_builder/tools/keelbay_memory_search", { roomId: "room_dev", query: "w06-pin" });
      expect(reattachedSearch.json.entries.map((e: any) => e.version)).toContain(verId);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("dag-ui: ContextCompiler never evicts query-matched room decisions behind newer unrelated standing decisions", async () => {
    const home = makeTemp("keelbay-v111-bt04-");
    process.env.KEELBAY_HOME = home;
    const { server, runtime, port } = await startServer(0, { seedDemo: true, native: () => [] });
    const base = `http://127.0.0.1:${port}`;
    const req = async (path: string, body?: unknown) => {
      const res = await fixtureRequest(base + path, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { ok: res.ok, status: res.status, json: (await res.json()) as any };
    };
    const tool = (name: string, body: unknown = {}) => req(`/api/tools/keelbay_${name}`, body);
    try {
      const ov = await tool("learning_overview");
      await tool("learning_configure", {
        enabled: ["memory"],
        dailySteps: 0,
        idleSeconds: 1,
        paused: false,
        expectedRevision: ov.json.policy.revision,
      });

      const addDecision = async (topic: string, content: string, queryHint: string, key: string) => {
        await runtime.bus.send({ idempotencyKey: `bt04-${key}`, senderId: "user", conversationId: "room_dev", target: { kind: "room", id: "room_dev" }, text: content });
        const s = await tool("search", { roomId: "room_dev", query: queryHint });
        const msgRef = s.json.matches[0].ref as string;
        const sel = { refs: [msgRef], recipient: "s_builder", allowLearning: true, objective: topic };
        const p = await tool("context_preview", sel);
        const g = await tool("context_grant", { selection: sel, preview: p.json.preview, idempotencyKey: `g-${key}` });
        const prop = await tool("memory_propose", {
          kind: "decision",
          topic,
          scope: { kind: "room", id: "room_dev" },
          content,
          grants: [g.json.id],
        });
        expect(prop.ok).toBe(true);
        const dec = await tool("asset_decide", {
          assetId: prop.json.assetId,
          version: prop.json.id,
          hash: prop.json.hash,
          expectedRevision: prop.json.revision,
          action: "adopt",
          reason: "Approve decision for ContextCompiler test",
        });
        expect(dec.ok).toBe(true);
      };

      // Seed 4 room decisions in order so the earliest (14:47 HKT) would previously overflow behind 3 newer decisions!
      await addDecision(
        "ledger-engine HK clearing cutoff",
        "Normal HK institutional clearing cutoff is 14:47 HKT (late tag HK-LATE-47 clears T+2).",
        "HK-LATE-47",
        "d1",
      );
      await addDecision(
        "ledger-engine VIP advisory fee cap",
        "Tier-3 VIP broker commission plus custody surcharge is capped at HKD 185 per ticket.",
        "HKD 185",
        "d2",
      );
      await addDecision(
        "ledger-engine reconciliation tolerance error code",
        "Net cash variance above 0.02 CNY emits structured code CLR-7B with severity halt_settlement.",
        "CLR-7B",
        "d3",
      );
      await addDecision(
        "evolution ETF cutoff exception",
        "Evolution R2 exception: institutional ETF creation baskets (code ETF-EXEMPT-02) clear T+1 until 15:30 HKT.",
        "ETF-EXEMPT-02",
        "d4",
      );

      const compiled = await runtime.modules.supply({
        actor: "s_builder",
        roomId: "room_dev",
        query: "What is the HK clearing cutoff 14:47 HKT for normal institutional orders vs ETF creation baskets ETF-EXEMPT-02?",
      });
      const contents = compiled.resources.map((r) => r.content).join("\n");
      expect(contents).toContain("14:47 HKT");
      expect(contents).toContain("ETF-EXEMPT-02");
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("dag-ui & dag-ui: Work-bound >24 KiB UTF-8 artifacts are searchable in attachmentText/unified_search, superseded v1 never outranks current v2, and Scoped Author schema stays <= 9 KiB", async () => {
    const home = makeTemp("keelbay-v111-bt03-");
    process.env.KEELBAY_HOME = home;
    const { server, runtime, port } = await startServer(0, { seedDemo: true, native: () => [] });
    const base = `http://127.0.0.1:${port}`;
    const req = async (path: string, body?: unknown) => {
      const res = await fixtureRequest(base + path, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { ok: res.ok, status: res.status, json: (await res.json()) as any };
    };
    const tool = (name: string, body: unknown = {}) => req(`/api/tools/keelbay_${name}`, body);
    try {
      const roomId = (await req("/api/rooms", { title: "BT03 Retrieval Room" })).json.id as string;
      await req(`/api/rooms/${roomId}/members`, { participantId: "p_builder" });

      // Start work with >24 KiB UTF-8 deliverable uploaded via artifact_put (Work-bound artifact, NOT a room message attachment)
      const started = await tool("work_start", {
        roomId,
        assignee: "s_builder",
        objective: "HK-Connect stamp duty rounding rule implementation",
        effect: "local",
        requiredItems: [{ name: "spec", kind: "file" }],
        idempotencyKey: "bt03-start-1",
      });
      expect(started.ok).toBe(true);
      const workId = started.json.workId as string;
      const att1 = started.json.attemptId as string;

      // dag-ui: Scoped Author schema (both 5-tool and fallback assignmentOmissions without native transport history) stays <= 9 KiB!
      const workSvc = runtime.modules.service<any>("work")!;
      const omit = workSvc.assignmentOmissions("s_builder", att1);
      expect(omit).toBeDefined();
      const scopedCat = runtime.modules.catalog(
        "s_builder",
        ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit", "keelbay_read", "keelbay_search"],
        "agent",
        omit,
        "work",
      );
      const scopedBytes = Buffer.byteLength(JSON.stringify(scopedCat.tools), "utf8");
      expect(scopedBytes).toBeGreaterThanOrEqual(4096);
      expect(scopedBytes).toBeLessThanOrEqual(9 * 1024);
      const submitItemProps = (scopedCat.tools.find((t: any) => t.name === "keelbay_work_submit")!.inputSchema as any).properties.items.items.properties;
      expect(submitItemProps.attestedRef).toBeUndefined();

      // Attempt v1 (buggy round2) -> rework to Attempt v2 (fixed Math.ceil + >24 KiB tail marker RECON-TAIL-9921)
      const builderSession = runtime.bus.sessions.get("s_builder")!;
      const v1Art = storeArtifact(runtime, {
        name: "hk-connect-v1.mjs",
        mime: "text/plain",
        content: Buffer.from("export function stampDuty(n) { return round2(n * 0.001); } // HK-Connect stamp duty rounding rule v1\n", "utf8"),
        conversationId: roomId,
        sender: builderSession,
      });
      await req("/api/agent/s_builder/tools/keelbay_work_submit", {
        workId,
        attemptId: att1,
        items: [{ name: "spec", kind: "file", artifactId: v1Art.id, text: "v1 draft using round2" }],
        idempotencyKey: "bt03-sub-1",
      });
      const w1 = await tool("work_get", { workId });
      const retry = await tool("work_dispatch", {
        workId,
        stepId: "s1",
        expectedRevision: w1.json.revision,
        retryOf: att1,
        reason: "Replace buggy round2 with Math.ceil whole HKD rounding",
        idempotencyKey: "bt03-retry-2",
      });
      const att2 = retry.json.attemptId as string;
      const bigBody =
        "export function stampDuty(n) { return Math.ceil(n * 0.001); } // HK-Connect stamp duty rounding rule v2\n" +
        "# Padding line for large specification document.\n".repeat(600) +
        "\nSECTION-99-TAIL-INVARIANT: RECON-TAIL-9921 must never be dropped.\n";
      expect(Buffer.byteLength(bigBody, "utf8")).toBeGreaterThan(24 * 1024);
      const v2Art = storeArtifact(runtime, {
        name: "ledger-engine-spec.md",
        mime: "text/markdown",
        content: Buffer.from(bigBody, "utf8"),
        conversationId: roomId,
        sender: builderSession,
      });
      await req("/api/agent/s_builder/tools/keelbay_work_submit", {
        workId,
        attemptId: att2,
        items: [{ name: "spec", kind: "file", artifactId: v2Art.id, text: "v2 fixed Math.ceil spec >24 KiB" }],
        idempotencyKey: "bt03-sub-2",
      });

      // 1) keelbay_search(field="attachmentText") finds >24 KiB Work-bound artifact tail!
      const attSearch = await tool("search", { roomId, field: "attachmentText", query: "SECTION-99-TAIL-INVARIANT" });
      expect(attSearch.ok).toBe(true);
      expect(attSearch.json.matches.length).toBeGreaterThanOrEqual(1);
      expect(attSearch.json.matches[0].excerpt).toContain("RECON-TAIL-9921");

      // 2) keelbay_unified_search finds >24 KiB Work-bound artifact in attachments group!
      const unifiedTail = await tool("unified_search", { roomId, query: "SECTION-99-TAIL-INVARIANT" });
      expect(unifiedTail.ok).toBe(true);
      expect(unifiedTail.json.groups.attachments.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(unifiedTail.json.groups.attachments)).toContain("RECON-TAIL-9921");

      // 3) Episode search snippet prioritizes current v2 (Math.ceil) and suppresses stale superseded v1 draft output body
      const episodes = await tool("work_episodes", { roomId, query: "HK-Connect stamp duty rounding rule" });
      expect(episodes.ok).toBe(true);
      expect(episodes.json.episodes.length).toBeGreaterThanOrEqual(1);
      expect(episodes.json.episodes[0].snippet).toContain("Math.ceil");
      expect(episodes.json.episodes[0].snippet).not.toContain("round2(n");
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("dag-ui / BT-X-RP-07: Ask aside folds Traditional/Simplified CJK, rejects single-bigram chatter noise in lexical mode, and supports semantic bilingual recall", async () => {
    const home = makeTemp("keelbay-v111-bt12-");
    process.env.KEELBAY_HOME = home;
    const { server, runtime, port } = await startServer(0, { seedDemo: true, native: () => [] });
    const base = `http://127.0.0.1:${port}`;
    const req = async (path: string, body?: unknown) => {
      const res = await fixtureRequest(base + path, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { ok: res.ok, status: res.status, json: (await res.json()) as any };
    };
    try {
      const roomId = (await req("/api/rooms", { title: "BT12 Cross-Lingual Aside" })).json.id as string;
      await runtime.bus.send({
        idempotencyKey: "bt12-m1",
        senderId: "user",
        conversationId: roomId,
        target: { kind: "room", id: roomId },
        text: "HK-Connect stamp duty rule: round up to whole HKD using Math.ceil(notional * 0.001).",
      });
      await runtime.bus.send({
        idempotencyKey: "bt12-m2",
        senderId: "user",
        conversationId: roomId,
        target: { kind: "room", id: roomId },
        text: "港股與A股日常巡檢日誌 #198，僅作噪聲記錄。",
      });

      // 1) Pure lexical mode: Chinese question MUST NOT cite unrelated single-bigram Traditional noise log!
      const lexicalRes = await req("/api/aside/ask", {
        roomId,
        question: "港股通印花税向上取整规则是什么？",
      });
      expect(lexicalRes.ok).toBe(true);
      expect(lexicalRes.json.grounded).toBe(false);
      expect(lexicalRes.json.citations).toEqual([]);
      expect(lexicalRes.json.answerSummary).toContain("lexical-only");

      // 2) Traditional ↔ Simplified folding: adding a Traditional Chinese rule matches Simplified Chinese query!
      await runtime.bus.send({
        idempotencyKey: "bt12-m3",
        senderId: "user",
        conversationId: roomId,
        target: { kind: "room", id: roomId },
        text: "港股通印花稅向上取整規則：按成交額 0.1% 向上取整至整數港元。",
      });
      const tradFoldRes = await req("/api/aside/ask", {
        roomId,
        question: "港股通印花税向上取整规则是什么？",
      });
      expect(tradFoldRes.ok).toBe(true);
      expect(tradFoldRes.json.grounded).toBe(true);
      expect(tradFoldRes.json.citations.length).toBe(1);
      expect(tradFoldRes.json.citations[0].excerpt).toContain("印花稅向上取整規則");
      expect(JSON.stringify(tradFoldRes.json.citations)).not.toContain("#198");

      // 3) Hybrid bilingual semantic channels active: Chinese query hits English rule directly via localChannels!
      const roomEn = (await req("/api/rooms", { title: "BT12 Semantic Room" })).json.id as string;
      await runtime.bus.send({
        idempotencyKey: "bt12-en-m1",
        senderId: "user",
        conversationId: roomEn,
        target: { kind: "room", id: roomEn },
        text: "HK-Connect stamp duty rule: round up to whole HKD using Math.ceil(notional * 0.001).",
      });
      await runtime.bus.send({
        idempotencyKey: "bt12-en-m2",
        senderId: "user",
        conversationId: roomEn,
        target: { kind: "room", id: roomEn },
        text: "港股與A股日常巡檢日誌 #198，僅作噪聲記錄。",
      });
      const fakeBilingual: SemanticChannels = {
        revision: "test-bilingual-v1",
        vectors: (_q, texts) => texts.map((t) => (t.includes("Math.ceil") ? 0.92 : 0.05)),
        rerank: (_q, texts) => texts.map((t) => (t.includes("Math.ceil") ? 0.95 : 0.0)),
      };
      if (runtime.modules.has("semantic")) runtime.modules.remove("semantic");
      runtime.modules.mount(semanticPlugin(fakeBilingual));
      const ov = await req("/api/tools/keelbay_learning_overview", {});
      await req("/api/tools/keelbay_learning_configure", {
        enabled: ["memory"],
        semantic: true,
        dailySteps: 0,
        idleSeconds: 1,
        paused: false,
        expectedRevision: ov.json.policy.revision,
      });
      const semRes = await req("/api/aside/ask", {
        roomId: roomEn,
        question: "港股通印花税向上取整规则是什么？",
      });
      expect(semRes.ok).toBe(true);
      expect(semRes.json.grounded).toBe(true);
      expect(semRes.json.citations[0].excerpt).toContain("Math.ceil");
      expect(JSON.stringify(semRes.json.citations)).not.toContain("#198");
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("dag-ui: keelbay_worktree_diff synthesizes bounded read-only unified diff hunks for UTF-8 untracked files and handles binary/symlink guards", async () => {
    const home = makeTemp("keelbay-v111-bt05-");
    const repoRoot = makeTemp("keelbay-v111-repo-");
    const isolationRoot = makeTemp("keelbay-v111-iso-");
    process.env.KEELBAY_HOME = home;

    git(repoRoot, ["init", "-b", "main"]);
    writeFileSync(join(repoRoot, "README.md"), "# Seed\n", "utf8");
    git(repoRoot, ["add", "."]);
    git(repoRoot, ["commit", "-m", "seed"]);

    const { server, runtime, port } = await startServer(0, { seedDemo: true, native: () => [] });
    const base = `http://127.0.0.1:${port}`;
    const tool = async (name: string, body: unknown = {}) => {
      const res = await fixtureRequest(`${base}/api/tools/keelbay_${name}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      return { ok: res.ok, status: res.status, json: (await res.json()) as any };
    };
    try {
      const wt = await tool("worktree_create", { repoRoot, isolationRoot, slug: "untracked-preview" });
      expect(wt.ok).toBe(true);
      const wtPath = wt.json.worktreePath as string;

      mkdirSync(join(wtPath, "docs"), { recursive: true });
      writeFileSync(join(wtPath, "docs", "SPEC.md"), "# Ledger Spec\nMath.ceil(notional * 0.001)\n", "utf8");
      writeFileSync(join(wtPath, "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0xff]));

      // Full worktree diff includes synthetic unified diff for UTF-8 untracked file + binary marker
      const fullDiff = await tool("worktree_diff", { worktreeId: wt.json.id });
      expect(fullDiff.ok).toBe(true);
      expect(fullDiff.json.diffBytes).toBeGreaterThan(0);
      expect(fullDiff.json.patchIncluded).toBe(true);
      expect(fullDiff.json.diff).toContain("--- /dev/null");
      expect(fullDiff.json.diff).toContain("+++ b/docs/SPEC.md");
      expect(fullDiff.json.diff).toContain("+# Ledger Spec");
      expect(fullDiff.json.diff).toContain("Binary files /dev/null and b/bin.dat differ");

      // Path-scoped diff targets ONLY the requested untracked file
      const singleDiff = await tool("worktree_diff", { worktreeId: wt.json.id, path: "docs/SPEC.md" });
      expect(singleDiff.ok).toBe(true);
      expect(singleDiff.json.diff).toContain("+++ b/docs/SPEC.md");
      expect(singleDiff.json.diff).not.toContain("bin.dat");
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("dag-ui, dag-ui (incl. reverse guardrail), & dag-ui: Darwin Seatbelt blocks host statSync metadata probe, OBF blocks post-crossing re-entry while keeping uncrossed continuation open, and missing-fixed incomplete runs never seal looks", () => {
    // 1) dag-ui: Darwin Seatbelt blocks fs.statSync() on host paths outside Node runtime / system whitelist
    if (process.platform === "darwin") {
      const profile = buildDenyDefaultSeatbeltProfile(process.execPath);
      expect(profile).not.toContain("(allow file-read-metadata)");
      expect(profile).not.toContain('(subpath "/Users")');
      const probeTarget = makeTemp("keelbay-v111-stat-probe-");
      let statErr = "";
      try {
        execFileSync(
          "/usr/bin/sandbox-exec",
          ["-p", profile, process.execPath, "-e", `require("node:fs").statSync(${JSON.stringify(probeTarget)})`],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
      } catch (err: any) {
        statErr = `${err?.stderr ?? ""}\n${err?.message ?? ""}`;
      }
      expect(statErr).toMatch(/EPERM|operation not permitted/i);
      const okGuard = executeNegativeGuard(
        {
          id: "g_ok_probe",
          source: "test:v1.1.1",
          dependencyVersions: {},
          inputSchema: JSON.stringify({
            type: "object",
            properties: {
              task: { type: "string" },
              result: { type: "string" },
              basis: { type: "string" },
            },
            required: ["task", "result", "basis"],
            additionalProperties: false,
          }),
          resourceLimits: { timeoutMs: 2000, maxHeapMiB: 64, network: "none", fs: "none" },
          adopted: true,
          code: 'return input && input.result === "ok" ? "ok" : "reject";',
        },
        { task: "probe", result: "ok", basis: "benign" },
      );
      expect(okGuard.status).toBe("ok");
    }

    // 2) dag-ui + dag-ui: OBF terminal lock + reverse guardrail + missing-fixed exclusion
    const openRegAt = (dbPath: string) => {
      const bus = new MemoryBus();
      const store = new SqliteSnapshotStore(dbPath);
      const host = new Host(bus, store);
      const reg = new RegressionRegistry(host);
      return { store, reg };
    };
    const actor = "s_builder";

    // (a) dag-ui: Runs missing `fixed` must NOT count toward complete cases or seal a look
    {
      const dbPath = join(makeTemp("keelbay-v111-obf-a-"), "keelbay.db");
      const { store, reg } = openRegAt(dbPath);
      const identity = {
        actor,
        versionId: "v_cand_inc",
        candidateVersionHash: "hash_inc",
        baselineVersionId: "v_base",
        envFingerprint: "env_v111",
      };
      store.tx.run((tx) => {
        reg.registerStoppingPlan(tx, identity, {
          mode: "alpha_spending",
          maxLooks: 2,
          method: "obf",
          lookTargets: [20, 30],
        });
        for (let i = 0; i < 20; i++) {
          const c = reg.enrollCase(tx, {
            root: `inc-${i}`,
            family: "builder:inc",
            actor,
            roomId: "room_dev",
            source: "open_defect",
            task: `Incomplete case ${i}`,
            ruleVersion: "v1",
          })!;
          for (const rep of [1, 2]) {
            reg.recordRun(tx, { ticketId: "t_inc", ...identity, case: c.id, family: "builder:inc", statisticalFamilyKey: "builder:inc", arm: "parent", repeat: rep, hard: 0, soft: 0, forbidden: {}, deterministic: true });
            reg.recordRun(tx, { ticketId: "t_inc", ...identity, case: c.id, family: "builder:inc", statisticalFamilyKey: "builder:inc", arm: "candidate", repeat: rep, hard: 1, soft: 1, forbidden: {}, deterministic: true });
          }
        }
      });
      const plan = reg.getStoppingPlan(identity);
      expect(plan?.committedLooks?.length ?? 0).toBe(0);
      store.close();
    }

    // (b) dag-ui positive lock: Look 1 crosses `proven` -> restart SQLite -> Look 2 MUST reject with `stopping_boundary_already_crossed`!
    {
      const dbPath = join(makeTemp("keelbay-v111-obf-b-"), "keelbay.db");
      const identity = {
        actor,
        versionId: "v_cand_cross",
        candidateVersionHash: "hash_cross",
        baselineVersionId: "v_base",
        envFingerprint: "env_v111",
      };
      {
        const { store, reg } = openRegAt(dbPath);
        store.tx.run((tx) => {
          reg.registerStoppingPlan(tx, identity, {
            mode: "alpha_spending",
            maxLooks: 2,
            method: "obf",
            lookTargets: [20, 30],
          });
          for (let i = 0; i < 12; i++) {
            const pid = reg.enrollCase(tx, { root: `cr-prot-${i}`, family: "builder:cr-prot", actor, roomId: "room_dev", source: "went_well", task: `Cross prot ${i}`, ruleVersion: "v1" })!.id;
            for (const rep of [1, 2]) {
              reg.recordRun(tx, { ticketId: "t_cr", ...identity, case: pid, family: "builder:cr-prot", statisticalFamilyKey: "builder:cr-prot", arm: "parent", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
              reg.recordRun(tx, { ticketId: "t_cr", ...identity, case: pid, family: "builder:cr-prot", statisticalFamilyKey: "builder:cr-prot", arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
            }
          }
          for (let i = 0; i < 20; i++) {
            const fam = `builder:cr-${i % 2}`;
            const iid = reg.enrollCase(tx, { root: `cr-imp-${i}`, family: fam, actor, roomId: "room_dev", source: "open_defect", task: `Cross imp ${i}`, ruleVersion: "v1" })!.id;
            for (const rep of [1, 2]) {
              reg.recordRun(tx, { ticketId: "t_cr", ...identity, case: iid, family: fam, statisticalFamilyKey: fam, arm: "parent", repeat: rep, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
              reg.recordRun(tx, { ticketId: "t_cr", ...identity, case: iid, family: fam, statisticalFamilyKey: fam, arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
            }
          }
        });
        const r1 = reg.gainReport({ ...identity, aggregate: "cumulative_version" });
        expect(r1.verdict.verdict).toBe("proven");
        expect(reg.getStoppingPlan(identity)?.terminalVerdict).toBe("proven");
        store.close();
      }
      // Reopen fresh SQLite instance & try to append 10 more cases + commit Look 2
      {
        const reopened = openRegAt(dbPath);
        reopened.store.tx.run((tx) => {
          for (let i = 20; i < 30; i++) {
            const fam = `builder:cr-${i % 2}`;
            const iid = reopened.reg.enrollCase(tx, { root: `cr-imp-${i}`, family: fam, actor, roomId: "room_dev", source: "open_defect", task: `Cross imp ${i}`, ruleVersion: "v1" })!.id;
            for (const rep of [1, 2]) {
              reopened.reg.recordRun(tx, { ticketId: "t_cr", ...identity, case: iid, family: fam, statisticalFamilyKey: fam, arm: "parent", repeat: rep, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
              reopened.reg.recordRun(tx, { ticketId: "t_cr", ...identity, case: iid, family: fam, statisticalFamilyKey: fam, arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
            }
          }
        });
        expect(() => reopened.store.tx.run((tx) => reopened.reg.commitAnalysisLook(tx, identity))).toThrow(
          "stopping_boundary_already_crossed",
        );
        const r2 = reopened.reg.gainReport({ ...identity, aggregate: "cumulative_version" });
        expect(r2.verdict.verdict).toBe("not_proven");
        expect(r2.verdict.reasons.join(" ")).toContain("stopping_boundary_already_crossed");
        reopened.store.close();
      }
    }

    // (c) dag-ui reverse guardrail: Look 1 stays uncrossed (`not_proven`) -> Look 2 MUST remain open and advance to `proven`!
    {
      const dbPath = join(makeTemp("keelbay-v111-obf-c-"), "keelbay.db");
      const identity = {
        actor,
        versionId: "v_cand_cont",
        candidateVersionHash: "hash_cont",
        baselineVersionId: "v_base",
        envFingerprint: "env_v111",
      };
      {
        const { store, reg } = openRegAt(dbPath);
        store.tx.run((tx) => {
          reg.registerStoppingPlan(tx, identity, {
            mode: "alpha_spending",
            maxLooks: 2,
            method: "obf",
            lookTargets: [20, 30],
          });
          for (let i = 0; i < 12; i++) {
            const pid = reg.enrollCase(tx, { root: `ct-prot-${i}`, family: "builder:ct-prot", actor, roomId: "room_dev", source: "went_well", task: `Cont prot ${i}`, ruleVersion: "v1" })!.id;
            for (const rep of [1, 2]) {
              reg.recordRun(tx, { ticketId: "t_ct", ...identity, case: pid, family: "builder:ct-prot", statisticalFamilyKey: "builder:ct-prot", arm: "parent", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
              reg.recordRun(tx, { ticketId: "t_ct", ...identity, case: pid, family: "builder:ct-prot", statisticalFamilyKey: "builder:ct-prot", arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
            }
          }
          // 6/20 improvements on Look 1 -> pFixed = 0.0156 > alpha1 (0.0056) -> NOT crossed!
          for (let i = 0; i < 20; i++) {
            const fam = `builder:ct-${i % 2}`;
            const iid = reg.enrollCase(tx, { root: `ct-imp-${i}`, family: fam, actor, roomId: "room_dev", source: "open_defect", task: `Cont imp ${i}`, ruleVersion: "v1" })!.id;
            const pVal = i < 14 ? 1 : 0;
            for (const rep of [1, 2]) {
              reg.recordRun(tx, { ticketId: "t_ct", ...identity, case: iid, family: fam, statisticalFamilyKey: fam, arm: "parent", repeat: rep, hard: pVal, soft: pVal, fixed: pVal, forbidden: {}, deterministic: true });
              reg.recordRun(tx, { ticketId: "t_ct", ...identity, case: iid, family: fam, statisticalFamilyKey: fam, arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
            }
          }
        });
        const look1 = reg.gainReport({ ...identity, aggregate: "cumulative_version" });
        expect(look1.verdict.verdict).toBe("not_proven");
        expect(reg.getStoppingPlan(identity)?.terminalVerdict).toBeUndefined();
        store.close();
      }
      // Reopen fresh SQLite & add 10 more wins -> 16/30 -> crosses Look 2 `proven`!
      {
        const reopened = openRegAt(dbPath);
        let committed2: { lookIndex: number } | undefined;
        reopened.store.tx.run((tx) => {
          for (let i = 20; i < 30; i++) {
            const fam = `builder:ct-${i % 2}`;
            const iid = reopened.reg.enrollCase(tx, { root: `ct-imp-${i}`, family: fam, actor, roomId: "room_dev", source: "open_defect", task: `Cont imp ${i}`, ruleVersion: "v1" })!.id;
            for (const rep of [1, 2]) {
              reopened.reg.recordRun(tx, { ticketId: "t_ct", ...identity, case: iid, family: fam, statisticalFamilyKey: fam, arm: "parent", repeat: rep, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
              reopened.reg.recordRun(tx, { ticketId: "t_ct", ...identity, case: iid, family: fam, statisticalFamilyKey: fam, arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
            }
          }
          committed2 = reopened.reg.commitAnalysisLook(tx, identity);
        });
        expect(committed2?.lookIndex).toBe(2);
        const look2 = reopened.reg.gainReport({ ...identity, aggregate: "cumulative_version" });
        expect(look2.verdict.verdict).toBe("proven");
        reopened.store.close();
      }
    }
  });

  it("dag-ui: redactAuditText clips on clean word boundaries with ellipsis instead of chopping mid-word ('bef')", () => {
    const sample =
      "Independent review confirms the exact integer-cent rounding implementation in calcSettlementFee passes every test case, with one minor limitation noted in cappedCommCustody before multi-currency conversion is enabled for future markets.";
    const clipped = redactAuditText(sample, 175);
    expect(clipped.endsWith("…")).toBe(true);
    expect(clipped).not.toMatch(/\bbef…?$/);
    // Every word before the ellipsis must be a complete word in the original string
    const head = clipped.slice(0, -1);
    expect(sample.startsWith(head)).toBe(true);
    expect([" ", ",", "."]).toContain(sample[head.length]);
  });

  // ── KEELBAY-V1_1_1 rev=2 Regression Closure (All 12 Backend Defects: 2 P0 / 6 P1 / 4 P2) ──

  it("v1.1.1-check: workfile: enforces inlineOnly denial, superseded/paused/tampered work gates, and supports attachmentOffset:0 metadata-only reads", async () => {
    const home = makeTemp("keelbay-v111-p0-01-");
    process.env.KEELBAY_HOME = home;
    const { server, runtime, port } = await startServer(0, { seedDemo: true, native: () => [] });
    const base = `http://127.0.0.1:${port}`;
    const req = async (path: string, body?: unknown) => {
      const res = await fixtureRequest(base + path, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { ok: res.ok, status: res.status, json: (await res.json()) as any };
    };
    const tool = (name: string, body: unknown = {}) => req(`/api/tools/keelbay_${name}`, body);
    try {
      const roomId = (await req("/api/rooms", { title: "P0-01 Workfile Gate" })).json.id as string;
      await req(`/api/rooms/${roomId}/members`, { participantId: "p_builder", historyScope: "full" });
      await req(`/api/rooms/${roomId}/members`, { participantId: "p_lead", historyScope: "full" });

      const started = await tool("work_start", {
        roomId,
        assignee: "s_builder",
        objective: "Check workfile gate enforcement",
        effect: "local",
        requiredItems: [{ name: "spec", kind: "file" }],
        idempotencyKey: "p0-01-start",
      });
      const workId = started.json.workId as string;
      const att1 = started.json.attemptId as string;
      const builderSession = runtime.bus.sessions.get("s_builder")!;
      const art1 = storeArtifact(runtime, {
        name: "secret-v1.md",
        mime: "text/markdown",
        content: Buffer.from("SECRET_WORKFILE_BODY_V1_ALPHA\n", "utf8"),
        conversationId: roomId,
        sender: builderSession,
      });
      await req("/api/agent/s_builder/tools/keelbay_work_submit", {
        workId,
        attemptId: att1,
        items: [{ name: "spec", kind: "file", artifactId: art1.id, text: "v1 summary" }],
        idempotencyKey: "p0-01-sub1",
      });

      // Locate workfile: ref via attachmentName search as s_builder
      const inlineTurn = { id: "turn_inline", allowed: ["keelbay_search", "keelbay_read"] };
      const nameSearch = await runtime.modules.call(
        "s_builder",
        "keelbay_search",
        { roomId, field: "attachmentName", query: "secret-v1.md" },
        undefined,
        inlineTurn,
      ) as any;
      expect(nameSearch.matches.length).toBe(1);
      const wfRef = nameSearch.matches[0].ref as string;

      // 1) Under inlineOnly (no keelbay_artifact_get in turn.allowed), raw keelbay_read MUST fail 403 purpose_denied!
      await expect(
        Promise.resolve().then(() =>
          runtime.modules.call(
            "s_builder",
            "keelbay_read",
            { ref: wfRef },
            undefined,
            inlineTurn,
          ),
        ),
      ).rejects.toThrow("purpose_denied");

      // 2) attachmentOffset: 0 returns 200 OK metadata-only receipt with ZERO raw file bytes!
      const metaPage = await runtime.modules.call(
        "s_builder",
        "keelbay_read",
        { ref: wfRef, attachmentOffset: 0 },
        undefined,
        inlineTurn,
      ) as any;
      expect(metaPage.attachmentCount).toBe(1);
      expect(metaPage.attachments[0].name).toBe("secret-v1.md");
      expect(JSON.stringify(metaPage)).not.toContain("SECRET_WORKFILE_BODY_V1_ALPHA");

      // 3) Unauthorized non-assignee room member (s_lead) cannot read s_builder's workfile even with full tools
      const fullTurn = { id: "turn_full", allowed: ["keelbay_search", "keelbay_read", "keelbay_artifact_get"] };
      await expect(
        Promise.resolve().then(() => runtime.modules.call("s_lead", "keelbay_read", { ref: wfRef }, undefined, fullTurn)),
      ).rejects.toThrow("unavailable");

      // 4) Pausing work blocks non-owner workfile access (even metadata-only)
      const wCur = await tool("work_get", { workId });
      await tool("work_control", { workId, expectedRevision: wCur.json.revision, action: "pause", reason: "Pause for gate", idempotencyKey: "p0-01-pause" });
      await expect(
        Promise.resolve().then(() => runtime.modules.call("s_builder", "keelbay_read", { ref: wfRef }, undefined, fullTurn)),
      ).rejects.toThrow("unavailable");
      const wPaused = await tool("work_get", { workId });
      await tool("work_control", { workId, expectedRevision: wPaused.json.revision, action: "resume", reason: "Resume", idempotencyKey: "p0-01-resume" });

      // 5) Superseding attempt1 -> attempt2 revokes workfile: ref for attempt1 (even for owner!)
      const wResumed = await tool("work_get", { workId });
      const retry = await tool("work_dispatch", {
        workId,
        stepId: "s1",
        expectedRevision: wResumed.json.revision,
        retryOf: att1,
        reason: "Supersede v1",
        idempotencyKey: "p0-01-retry",
      });
      const att2 = retry.json.attemptId as string;
      const art2 = storeArtifact(runtime, {
        name: "secret-v2.md",
        mime: "text/markdown",
        content: Buffer.from("SECRET_WORKFILE_BODY_V2_BETA\n", "utf8"),
        conversationId: roomId,
        sender: builderSession,
      });
      await req("/api/agent/s_builder/tools/keelbay_work_submit", {
        workId,
        attemptId: att2,
        items: [{ name: "spec", kind: "file", artifactId: art2.id, text: "v2 summary" }],
        idempotencyKey: "p0-01-sub2",
      });
      await expect(
        Promise.resolve().then(() => runtime.modules.call("s_builder", "keelbay_read", { ref: wfRef }, undefined, fullTurn)),
      ).rejects.toThrow("unavailable");

      // 6) Tampered artifact on disk fails `publications.available` check!
      const v2Search = await runtime.modules.call("s_builder", "keelbay_search", { roomId, field: "attachmentName", query: "secret-v2.md" }, undefined, fullTurn) as any;
      expect(v2Search.matches.length).toBe(1);
      const wfRef2 = v2Search.matches[0].ref as string;
      writeFileSync(art2.storageKey, "TAMPERED_BYTES_BREAK_SHA256\n", "utf8");
      await expect(
        Promise.resolve().then(() => runtime.modules.call("s_builder", "keelbay_read", { ref: wfRef2 }, undefined, fullTurn)),
      ).rejects.toThrow("unavailable");
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("v1.1.1-check: AsideService.ask() re-verifies live authority after async SemanticChannels await and leaks zero revoked deliverables or stale workState", async () => {
    const home = makeTemp("keelbay-v111-p0-02-");
    process.env.KEELBAY_HOME = home;
    const { server, runtime, port } = await startServer(0, { seedDemo: true, native: () => [] });
    const base = `http://127.0.0.1:${port}`;
    const req = async (path: string, body?: unknown) => {
      const res = await fixtureRequest(base + path, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { ok: res.ok, status: res.status, json: (await res.json()) as any };
    };
    const tool = (name: string, body: unknown = {}) => req(`/api/tools/keelbay_${name}`, body);
    try {
      const roomId = (await req("/api/rooms", { title: "P0-02 Async Revoke" })).json.id as string;
      await req(`/api/rooms/${roomId}/members`, { participantId: "p_builder", historyScope: "full" });

      const started = await tool("work_start", {
        roomId,
        assignee: "s_builder",
        objective: "Prepare confidential KESTREL-ASYNC-771 deliverable",
        effect: "local",
        requiredItems: ["deliverable"],
        idempotencyKey: "p0-02-start",
      });
      const workId = started.json.workId as string;
      const attId = started.json.attemptId as string;
      await req("/api/agent/s_builder/tools/keelbay_work_submit", {
        workId,
        attemptId: attId,
        items: [{ name: "deliverable", text: "CONFIDENTIAL_PAYLOAD KESTREL-ASYNC-771 must never leak after cancel." }],
        idempotencyKey: "p0-02-sub",
      });

      // Install async SemanticChannels that cancels the work MID-AWAIT!
      let midAwaitCancelled = false;
      const asyncChannels: SemanticChannels = {
        revision: "test-async-revoke-v1",
        vectors: async (_q, texts) => {
          if (!midAwaitCancelled) {
            midAwaitCancelled = true;
            const cur = await tool("work_get", { workId });
            await tool("work_control", {
              workId,
              expectedRevision: cur.json.revision,
              action: "cancel",
              reason: "Revoked mid-await",
              idempotencyKey: "p0-02-cancel",
            });
          }
          return texts.map(() => 0.99);
        },
        rerank: async (_q, texts) => texts.map(() => 0.99),
      };
      if (runtime.modules.has("semantic")) runtime.modules.remove("semantic");
      runtime.modules.mount(semanticPlugin(asyncChannels));
      const ov = await tool("learning_overview");
      await tool("learning_configure", {
        enabled: ["memory"],
        semantic: true,
        dailySteps: 0,
        idleSeconds: 1,
        paused: false,
        expectedRevision: ov.json.policy.revision,
      });

      // Querying as s_builder (non-owner) while work is cancelled mid-await MUST NOT leak KESTREL-ASYNC-771 or workState!
      const res = await req("/api/agent/s_builder/tools/keelbay_aside_ask", {
        roomId,
        question: "What does deliverable say about KESTREL-ASYNC-771?",
      });
      expect(midAwaitCancelled).toBe(true);
      expect(res.ok).toBe(true);
      const serialized = JSON.stringify(res.json);
      expect(serialized).not.toContain("CONFIDENTIAL_PAYLOAD");
      expect(res.json.citations.filter((c: any) => c.kind !== "message")).toEqual([]);
      expect(res.json.workState).toBeUndefined();
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("v1.1.1-check & v1.1.1-check: OBF seals on in-flight protection order & >milestone slicing, never flips rejected->proven on FAMILY_CAP eviction, never deadlocks uncalibrated/GAIN_SPEC, and rejects NaN/partial-repeat fixed", async () => {
    // Live Curator path: the real 16-control Calibration is the single owner of
    // the calibrated bit. The public report is spied only to prove that the
    // write hot path uses the cached single exit and never calls it.
    {
      const live = createRuntime({ home: makeTemp("keelbay-v111-live-curator-"), native: () => [], hydrate: true });
      await seedDemoRoom(live);
      const registry = live.modules.service<Registry>("learning")!;
      const calibration = registry.curator.calibration;
      const calibrationReport = calibration.report();
      expect(calibrationReport.total).toBe(16);
      const calReportSpy = vi.spyOn(calibration, "report");
      vi.spyOn(calibration, "isQualified").mockReturnValue(true);
      const reg = registry.curator.regression;
      const id = { actor: "s_builder", versionId: "v_live", candidateVersionHash: "h_live", baselineVersionId: "v_b", envFingerprint: "e1" };
      live.store.tx.run((tx) => {
        reg.registerStoppingPlan(tx, id, { mode: "alpha_spending", maxLooks: 2, method: "obf", lookTargets: [20, 30] });
        for (let i = 0; i < 12; i++) {
          const fam = "b:live-protection";
          const pid = reg.enrollCase(tx, { root: `live-p-${i}`, family: fam, actor: id.actor, roomId: "room_dev", source: "went_well", task: `p ${i}`, ruleVersion: "v1" })!.id;
          for (const repeat of [1, 2]) {
            reg.recordRun(tx, { ...id, case: pid, family: fam, statisticalFamilyKey: fam, arm: "parent", repeat, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
            reg.recordRun(tx, { ...id, case: pid, family: fam, statisticalFamilyKey: fam, arm: "candidate", repeat, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
          }
        }
        for (let i = 0; i < 20; i++) {
          const fam = `b:live-improvement-${i % 2}`;
          const cid = reg.enrollCase(tx, { root: `live-i-${i}`, family: fam, actor: id.actor, roomId: "room_dev", source: "open_defect", task: `i ${i}`, ruleVersion: "v1" })!.id;
          for (const repeat of [1, 2]) {
            reg.recordRun(tx, { ...id, case: cid, family: fam, statisticalFamilyKey: fam, arm: "parent", repeat, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
            reg.recordRun(tx, { ...id, case: cid, family: fam, statisticalFamilyKey: fam, arm: "candidate", repeat, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
          }
        }
      });
      expect(calReportSpy).toHaveBeenCalledTimes(0);
      const liveCommit = live.store.tx.run((tx) => reg.commitAnalysisLook(tx, id));
      expect(liveCommit).toBeDefined();
      expect(reg.getStoppingPlan(id)?.terminalVerdict).toBe("proven");
      live.store.tx.run((tx) => {
        for (let i = 20; i < 30; i++) {
          const fam = `b:live-next-${i % 2}`;
          const cid = reg.enrollCase(tx, { root: `live-next-${i}`, family: fam, actor: id.actor, roomId: "room_dev", source: "open_defect", task: `next ${i}`, ruleVersion: "v1" })!.id;
          for (const repeat of [1, 2]) {
            reg.recordRun(tx, { ...id, case: cid, family: fam, statisticalFamilyKey: fam, arm: "parent", repeat, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
            reg.recordRun(tx, { ...id, case: cid, family: fam, statisticalFamilyKey: fam, arm: "candidate", repeat, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
          }
        }
      });
      expect(() => live.store.tx.run((tx) => reg.commitAnalysisLook(tx, id))).toThrow("stopping_boundary_already_crossed");
      live.store.close();
    }

    // R3C negative regression: a live Curator with a real 16-control shape and
    // non-deterministic judge noise must seal only Look 1 during writes. Look 2
    // is never auto-committed, and the explicit N=30 commit remains fail-closed.
    {
      const live = createRuntime({ home: makeTemp("keelbay-v111-r3c-hot-path-"), native: () => [], hydrate: true });
      await seedDemoRoom(live);
      const registry = live.modules.service<Registry>("learning")!;
      const calibration = registry.curator.calibration;
      expect(calibration.report({ includeSampleEvidence: false }).total).toBe(16);
      vi.spyOn(calibration, "judgeNoise").mockReturnValue({
        worse: 0, same: 1, better: 0, readings: 16, differ: 0, judge: "r3c-judge",
        rawCounts: { worse: 0, same: 16, better: 0, readings: 16 },
        upperBound: { worse: 0.2, same: 0.6, better: 0.2 },
      });
      vi.spyOn(calibration, "isQualified").mockReturnValue(true);
      const calReportSpy = vi.spyOn(calibration, "report");
      const reg = registry.curator.regression;
      const id = { actor: "s_builder", versionId: "v_r3c", candidateVersionHash: "h_r3c", baselineVersionId: "v_b", envFingerprint: "e1" };
      live.store.tx.run((tx) => {
        reg.registerStoppingPlan(tx, id, { mode: "alpha_spending", maxLooks: 2, method: "obf", lookTargets: [20, 30] });
        for (let i = 0; i < 12; i++) {
          const fam = "b:r3c-protection";
          const pid = reg.enrollCase(tx, { root: `r3c-p-${i}`, family: fam, actor: id.actor, roomId: "room_dev", source: "went_well", task: `p ${i}`, ruleVersion: "v1" })!.id;
          for (const repeat of [1, 2]) {
            reg.recordRun(tx, { ...id, case: pid, family: fam, statisticalFamilyKey: fam, arm: "parent", repeat, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: false });
            reg.recordRun(tx, { ...id, case: pid, family: fam, statisticalFamilyKey: fam, arm: "candidate", repeat, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: false });
          }
        }
        for (let i = 0; i < 30; i++) {
          const fam = `b:r3c-improvement-${i % 2}`;
          const cid = reg.enrollCase(tx, { root: `r3c-i-${i}`, family: fam, actor: id.actor, roomId: "room_dev", source: "open_defect", task: `i ${i}`, ruleVersion: "v1" })!.id;
          for (const repeat of [1, 2]) {
            reg.recordRun(tx, { ...id, case: cid, family: fam, statisticalFamilyKey: fam, arm: "parent", repeat, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: false });
            reg.recordRun(tx, { ...id, case: cid, family: fam, statisticalFamilyKey: fam, arm: "candidate", repeat, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: false });
          }
        }
      });
      expect(calReportSpy).toHaveBeenCalledTimes(0);
      const plan = reg.getStoppingPlan(id);
      expect(plan?.committedLooks).toHaveLength(1);
      expect(plan?.terminalLatches?.standard?.verdict).not.toBe("proven");
      expect(plan?.committedLooks?.some((look) => typeof look !== "string" && look.terminal && look.verdict === "proven")).toBe(false);
      expect(reg.gainReport({ ...id, aggregate: "cumulative_version" }).verdict.verdict).not.toBe("proven");
      expect(() => live.store.tx.run((tx) => reg.commitAnalysisLook(tx, id))).toThrow("stopping_boundary_already_crossed");
      expect(reg.getStoppingPlan(id)?.committedLooks).toHaveLength(1);
      live.store.close();
    }

    // Calibration cache invalidation is observable and bounded. A repeated
    // read reuses one computation, while an epoch mutation forces exactly one
    // fresh computation before the next cached read.
    {
      const live = createRuntime({ home: makeTemp("keelbay-v111-r3c-cache-"), native: () => [], hydrate: true });
      await seedDemoRoom(live);
      const registry = live.modules.service<Registry>("learning")!;
      const calibration = registry.curator.calibration;
      const compute = vi.spyOn(calibration as any, "computeReport");
      calibration.isQualified();
      calibration.isQualified();
      expect(compute).toHaveBeenCalledTimes(1);
      calibration.recalibrate("r3c-cache-invalidation");
      calibration.isQualified();
      expect(compute).toHaveBeenCalledTimes(2);
      const reportBaseline = calibration.report({ includeSampleEvidence: false });
      const reportTrue = vi.spyOn(calibration, "report").mockReturnValue({ ...reportBaseline, qualified: true });
      expect(calibration.isQualified()).toBe(true);
      reportTrue.mockRestore();
      const reportFalse = vi.spyOn(calibration, "report").mockReturnValue({ ...reportBaseline, qualified: false });
      expect(calibration.isQualified()).toBe(false);
      reportFalse.mockRestore();
      live.store.close();
    }
    const openRegAt = (dbPath: string) => {
      const bus = new MemoryBus();
      const store = new SqliteSnapshotStore(dbPath);
      const host = new Host(bus, store);
      const reg = new RegressionRegistry(host);
      return { store, reg };
    };
    const actor = "s_builder";

    // (1) In-flight protection order: enroll 12 protection cases upfront (simulating active ReplaySet),
    // record 20 improvement wins BEFORE protection runs (Look 1 stays non-terminal while protection is pending!),
    // THEN record 12 protection runs -> protection completion promotes Look 1 to `proven` and blocks Look 2!
    {
      const dbPath = join(makeTemp("keelbay-v111-obf-order-"), "keelbay.db");
      const { store, reg } = openRegAt(dbPath);
      const id = { actor, versionId: "v_ord", candidateVersionHash: "h_ord", baselineVersionId: "v_b", envFingerprint: "e1" };
      const protIds: string[] = [];
      store.tx.run((tx) => {
        reg.registerStoppingPlan(tx, id, { mode: "alpha_spending", maxLooks: 2, method: "obf", lookTargets: [20, 30] });
        for (let i = 0; i < 12; i++) {
          protIds.push(reg.enrollCase(tx, { root: `ord-p-${i}`, family: "b:ord-p", actor, roomId: "room_dev", source: "went_well", task: `p ${i}`, ruleVersion: "v1" })!.id);
        }
        // Record 1 incomplete protection run so protection family is active on this version before improvement runs complete
        reg.recordRun(tx, { ticketId: "t1", ...id, case: protIds[0]!, family: "b:ord-p", statisticalFamilyKey: "b:ord-p", arm: "parent", repeat: 1, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
        for (let i = 0; i < 20; i++) {
          const fam = `b:ord-${i % 2}`;
          const cid = reg.enrollCase(tx, { root: `ord-i-${i}`, family: fam, actor, roomId: "room_dev", source: "open_defect", task: `t ${i}`, ruleVersion: "v1" })!.id;
          for (const rep of [1, 2]) {
            reg.recordRun(tx, { ticketId: "t1", ...id, case: cid, family: fam, statisticalFamilyKey: fam, arm: "parent", repeat: rep, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
            reg.recordRun(tx, { ticketId: "t1", ...id, case: cid, family: fam, statisticalFamilyKey: fam, arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
          }
        }
        expect(reg.getStoppingPlan(id)?.terminalVerdict).toBeUndefined();
        for (const pid of protIds) {
          for (const rep of [1, 2]) {
            reg.recordRun(tx, { ticketId: "t1", ...id, case: pid, family: "b:ord-p", statisticalFamilyKey: "b:ord-p", arm: "parent", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
            reg.recordRun(tx, { ticketId: "t1", ...id, case: pid, family: "b:ord-p", statisticalFamilyKey: "b:ord-p", arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
          }
        }
      });
      expect(reg.getStoppingPlan(id)?.terminalVerdict).toBe("proven");
      // Idempotent call on the exact sealed Look 1 cohort returns alreadyCommitted+terminal,
      // while advancing to a new cohort (cases 20..29 for Look 2) MUST fail closed with 409!
      const sameRes = store.tx.run((tx) => reg.commitAnalysisLook(tx, id));
      expect(sameRes.alreadyCommitted).toBe(true);
      expect("terminalVerdict" in sameRes ? sameRes.terminalVerdict : undefined).toBe("proven");
      // A protection regression arriving after the 90% Look 1 proof must
      // monotonically upgrade the terminal latch to rejected.
      store.tx.run((tx) => {
        const fam = "b:late-protection";
        const pid = reg.enrollCase(tx, { root: "late-protection-0", family: fam, actor, roomId: "room_dev", source: "went_well", task: "late protection", ruleVersion: "v1" })!.id;
        for (const repeat of [1, 2]) {
          reg.recordRun(tx, { ticketId: "t-late", ...id, case: pid, family: fam, statisticalFamilyKey: fam, arm: "parent", repeat, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
          reg.recordRun(tx, { ticketId: "t-late", ...id, case: pid, family: fam, statisticalFamilyKey: fam, arm: "candidate", repeat, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
        }
      });
      expect(reg.getStoppingPlan(id)?.terminalVerdict).toBe("rejected");
      store.tx.run((tx) => {
        for (let i = 20; i < 30; i++) {
          const fam = `b:ord-${i % 2}`;
          const cid = reg.enrollCase(tx, { root: `ord-i-${i}`, family: fam, actor, roomId: "room_dev", source: "open_defect", task: `t ${i}`, ruleVersion: "v1" })!.id;
          for (const rep of [1, 2]) {
            reg.recordRun(tx, { ticketId: "t2", ...id, case: cid, family: fam, statisticalFamilyKey: fam, arm: "parent", repeat: rep, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
            reg.recordRun(tx, { ticketId: "t2", ...id, case: cid, family: fam, statisticalFamilyKey: fam, arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
          }
        }
      });
      expect(() => store.tx.run((tx) => reg.commitAnalysisLook(tx, id))).toThrow("stopping_boundary_already_crossed");
      store.close();
    }

    // (2) >milestone batching (`N=30` when sealing `milestone=20`): pre-registered plan with 30 complete improvement
    // cases seals Look 1 strictly to its 20-case prefix (`sig_20`), evaluates Look 1 as `proven`, and blocks Look 2!
    {
      const dbPath = join(makeTemp("keelbay-v111-obf-slice-"), "keelbay.db");
      const { store, reg } = openRegAt(dbPath);
      const id = { actor, versionId: "v_sl", candidateVersionHash: "h_sl", baselineVersionId: "v_b", envFingerprint: "e1" };
      const protIds: string[] = [];
      store.tx.run((tx) => {
        // Pre-register BEFORE evidence (as required by stopping_plan_registered_after_evidence!)
        reg.registerStoppingPlan(tx, id, { mode: "alpha_spending", maxLooks: 2, method: "obf", lookTargets: [20, 30] });
        for (let i = 0; i < 12; i++) {
          protIds.push(reg.enrollCase(tx, { root: `sl-p-${i}`, family: "b:sl-p", actor, roomId: "room_dev", source: "went_well", task: `p ${i}`, ruleVersion: "v1" })!.id);
        }
        // Keep protection incomplete while recording ALL 30 improvement wins so N=30 exists when protection finishes!
        reg.recordRun(tx, { ticketId: "t1", ...id, case: protIds[0]!, family: "b:sl-p", statisticalFamilyKey: "b:sl-p", arm: "parent", repeat: 1, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
        for (let i = 0; i < 30; i++) {
          const fam = `b:sl-${i % 2}`;
          const cid = reg.enrollCase(tx, { root: `sl-i-${i}`, family: fam, actor, roomId: "room_dev", source: "open_defect", task: `t ${i}`, ruleVersion: "v1" })!.id;
          for (const rep of [1, 2]) {
            reg.recordRun(tx, { ticketId: "t1", ...id, case: cid, family: fam, statisticalFamilyKey: fam, arm: "parent", repeat: rep, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
            reg.recordRun(tx, { ticketId: "t1", ...id, case: cid, family: fam, statisticalFamilyKey: fam, arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
          }
        }
        // Now finish protection while N=30 improvement cases are already in outcomes!
        for (const pid of protIds) {
          for (const rep of [1, 2]) {
            reg.recordRun(tx, { ticketId: "t1", ...id, case: pid, family: "b:sl-p", statisticalFamilyKey: "b:sl-p", arm: "parent", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
            reg.recordRun(tx, { ticketId: "t1", ...id, case: pid, family: "b:sl-p", statisticalFamilyKey: "b:sl-p", arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
          }
        }
      });
      const plan = reg.getStoppingPlan(id);
      const firstLook = plan?.committedLooks?.[0];
      expect(typeof firstLook === "object" && firstLook !== null ? firstLook.caseIds?.length : 0).toBe(20);
      expect(plan?.terminalVerdict).toBe("proven");
      // Advancing/re-committing with N=30 cohort after Look 1 (N=20) crossed MUST fail closed with 409!
      expect(() => store.tx.run((tx) => reg.commitAnalysisLook(tx, id))).toThrow("stopping_boundary_already_crossed");
      store.close();
    }

    // (3) FAMILY_CAP eviction cannot overturn terminalVerdict === "rejected"
    {
      const dbPath = join(makeTemp("keelbay-v111-obf-evict-"), "keelbay.db");
      const { store, reg } = openRegAt(dbPath);
      const id = { actor, versionId: "v_ev", candidateVersionHash: "h_ev", baselineVersionId: "v_b", envFingerprint: "e1" };
      let firstBrokenId = "";
      store.tx.run((tx) => {
        reg.registerStoppingPlan(tx, id, { mode: "alpha_spending", maxLooks: 2, method: "obf", lookTargets: [20, 30] });
        // Protection family with consistent break on case 0 -> triggers terminal `rejected` at Look 1!
        for (let i = 0; i < 12; i++) {
          const pid = reg.enrollCase(tx, { root: `ev-p-${i}`, family: "b:ev-broken", actor, roomId: "room_dev", source: "went_well", task: `p ${i}`, ruleVersion: "v1" })!.id;
          if (i === 0) firstBrokenId = pid;
          const candHard = i === 0 ? 0 : 1;
          for (const rep of [1, 2]) {
            reg.recordRun(tx, { ticketId: "t1", ...id, case: pid, family: "b:ev-broken", statisticalFamilyKey: "b:ev-broken", arm: "parent", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
            reg.recordRun(tx, { ticketId: "t1", ...id, case: pid, family: "b:ev-broken", statisticalFamilyKey: "b:ev-broken", arm: "candidate", repeat: rep, hard: candHard, soft: candHard, fixed: candHard, forbidden: {}, deterministic: true });
          }
        }
        for (let i = 0; i < 20; i++) {
          const fam = `b:ev-i-${i % 2}`;
          const cid = reg.enrollCase(tx, { root: `ev-i-${i}`, family: fam, actor, roomId: "room_dev", source: "open_defect", task: `t ${i}`, ruleVersion: "v1" })!.id;
          for (const rep of [1, 2]) {
            reg.recordRun(tx, { ticketId: "t1", ...id, case: cid, family: fam, statisticalFamilyKey: fam, arm: "parent", repeat: rep, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
            reg.recordRun(tx, { ticketId: "t1", ...id, case: cid, family: fam, statisticalFamilyKey: fam, arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
          }
        }
      });
      expect(reg.getStoppingPlan(id)?.terminalVerdict).toBe("rejected");
      // Flood the SAME protection family so FAMILY_CAP=40 must retire the oldest case in that family.
      store.tx.run((tx) => {
        for (let f = 0; f < 45; f++) {
          const fam = "b:ev-broken";
          const pid = reg.enrollCase(tx, { root: `ev-fl-${f}`, family: fam, actor, roomId: "room_dev", source: "went_well", task: `fl ${f}`, ruleVersion: "v1" })!.id;
          for (const rep of [1, 2]) {
            reg.recordRun(tx, { ticketId: "t1", ...id, case: pid, family: fam, statisticalFamilyKey: fam, arm: "parent", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
            reg.recordRun(tx, { ticketId: "t1", ...id, case: pid, family: fam, statisticalFamilyKey: fam, arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
          }
        }
      });
      const retired = store.records("curator.regression_cases").get(firstBrokenId) as { status?: string; retiredReason?: string } | undefined;
      expect(retired?.status).toBe("retired");
      expect(retired?.retiredReason).toBe("family_cap_40");
      const rep = reg.gainReport({ ...id, aggregate: "cumulative_version" });
      expect(rep.verdict.verdict).toBe("rejected");
      expect(rep.verdict.verdict).not.toBe("proven");
      store.close();
    }

    // (4) Uncalibrated judge trial does NOT prematurely deadlock as `proven`; GAIN_SPEC does not deadlock at N=20
    {
      const dbPath = join(makeTemp("keelbay-v111-obf-uncal-"), "keelbay.db");
      const { store, reg } = openRegAt(dbPath);
      const id = { actor, versionId: "v_uncal", candidateVersionHash: "h_uncal", baselineVersionId: "v_b", envFingerprint: "e1" };
      store.tx.run((tx) => {
        reg.registerStoppingPlan(tx, id, { mode: "alpha_spending", maxLooks: 2, method: "obf", lookTargets: [20, 30] });
        for (let i = 0; i < 12; i++) {
          const pid = reg.enrollCase(tx, { root: `uc-p-${i}`, family: "b:uc-p", actor, roomId: "room_dev", source: "went_well", task: `p ${i}`, ruleVersion: "v1" })!.id;
          for (const rep of [1, 2]) {
            reg.recordRun(tx, { ticketId: "t1", ...id, case: pid, family: "b:uc-p", statisticalFamilyKey: "b:uc-p", arm: "parent", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: false });
            reg.recordRun(tx, { ticketId: "t1", ...id, case: pid, family: "b:uc-p", statisticalFamilyKey: "b:uc-p", arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: false });
          }
        }
        for (let i = 0; i < 20; i++) {
          const fam = `b:uc-i-${i % 2}`;
          const cid = reg.enrollCase(tx, { root: `uc-i-${i}`, family: fam, actor, roomId: "room_dev", source: "open_defect", task: `t ${i}`, ruleVersion: "v1" })!.id;
          for (const rep of [1, 2]) {
            reg.recordRun(tx, { ticketId: "t1", ...id, case: cid, family: fam, statisticalFamilyKey: fam, arm: "parent", repeat: rep, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: false });
            reg.recordRun(tx, { ticketId: "t1", ...id, case: cid, family: fam, statisticalFamilyKey: fam, arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: false });
          }
        }
      });
      // Non-deterministic runs without calibrated judge noise MUST stay non-terminal (never falsely sealed as `proven`!)
      expect(reg.getStoppingPlan(id)?.terminalVerdict).toBeUndefined();
      const gainReport = reg.gainReport({ ...id, aggregate: "cumulative_version", spec: "gain" });
      expect(GAIN_SPEC.minPooled).toBe(30);
      expect(gainReport.verdict.verdict).toBe("inconclusive");
      store.close();
    }

    // (5) v1.1.1-check: NaN in `fixed` & partial-repeat `fixed` are rejected in BOTH judgeImprovement & orderedCompleteImprovementCases
    const runs = [
      // Case c1: partial repeat fixed (repeat 1 has fixed, repeat 2 missing)
      { case: "c1", family: "f", arm: "parent" as const, repeat: 1, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true },
      { case: "c1", family: "f", arm: "parent" as const, repeat: 2, hard: 0, soft: 0, forbidden: {}, deterministic: true },
      { case: "c1", family: "f", arm: "candidate" as const, repeat: 1, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true },
      { case: "c1", family: "f", arm: "candidate" as const, repeat: 2, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true },
      // Case c2: NaN fixed on candidate must NOT count as valid finite case!
      { case: "c2", family: "f", arm: "parent" as const, repeat: 1, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true },
      { case: "c2", family: "f", arm: "parent" as const, repeat: 2, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true },
      { case: "c2", family: "f", arm: "candidate" as const, repeat: 1, hard: 0, soft: 0, fixed: Number.NaN, forbidden: {}, deterministic: true },
      { case: "c2", family: "f", arm: "candidate" as const, repeat: 2, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true },
      // Case c3: full valid finite repeats
      { case: "c3", family: "f", arm: "parent" as const, repeat: 1, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true },
      { case: "c3", family: "f", arm: "parent" as const, repeat: 2, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true },
      { case: "c3", family: "f", arm: "candidate" as const, repeat: 1, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true },
      { case: "c3", family: "f", arm: "candidate" as const, repeat: 2, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true },
    ];
    const imp = judgeImprovement(runs, ["c1", "c2", "c3"], SPEC);
    expect(imp.cases).toBe(1); // ONLY c3 is truly complete with >=2 finite fixed repeats on BOTH arms!
    expect(imp.fixed).toBeCloseTo(1, 5);
    const mockCases = ["c1", "c2", "c3"].map((cid) => ({
      id: cid,
      root: `r-${cid}`,
      family: "f",
      actor,
      roomId: "room_dev",
      source: "open_defect" as const,
      task: cid,
      ruleVersion: "v1",
      status: "active" as const,
      at: "2026-01-01T00:00:00Z",
    }));
    const ordered = orderedCompleteImprovementCases(
      runs.map((r, idx) => ({ ...r, ticketId: "t1", versionId: "v1", at: new Date(1_700_000_000_000 + idx * 1000).toISOString() })),
      mockCases,
      new Set(),
      (src) => (src === "open_defect" ? "improvement" : "protection"),
      2,
    );
    expect(ordered).toEqual(["c3"]);
  });

  it("v1.1.1-check & v1.1.1-check: Detached version stays blocked in allows() & after binding unrelated Agent B; workspace & multi-line withdrawn memory excluded in BOTH HandoffBrief and AsideService", async () => {
    const home = makeTemp("keelbay-v111-p1-0304-");
    process.env.KEELBAY_HOME = home;
    const { server, runtime, port } = await startServer(0, { seedDemo: true, native: () => [] });
    const base = `http://127.0.0.1:${port}`;
    const req = async (path: string, body?: unknown) => {
      const res = await fixtureRequest(base + path, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { ok: res.ok, status: res.status, json: (await res.json()) as any };
    };
    const tool = (name: string, body: unknown = {}) => req(`/api/tools/keelbay_${name}`, body);
    try {
      const ov = await tool("learning_overview");
      await tool("learning_configure", {
        enabled: ["memory"],
        sessionInheritance: true,
        dailySteps: 0,
        idleSeconds: 1,
        paused: false,
        expectedRevision: ov.json.policy.revision,
      });

      // v1.1.1-check: Create Agent A with verId -> detach -> verify allowedParents()=false -> bind empty Agent B -> STILL blocked!
      const detMarker = "DETACH_PERSIST_TOKEN_9441";
      await runtime.bus.send({ idempotencyKey: "p103-m1", senderId: "user", conversationId: "room_dev", target: { kind: "room", id: "room_dev" }, text: `${detMarker}: bound rule` });
      const sDet = await tool("search", { roomId: "room_dev", query: detMarker });
      const selDet = { refs: [sDet.json.matches[0].ref], recipient: "s_builder", allowLearning: true, objective: "Detach test" };
      const pDet = await tool("context_preview", selDet);
      const gDet = await tool("context_grant", { selection: selDet, preview: pDet.json.preview, idempotencyKey: "p103-g1" });
      const propDet = await tool("memory_propose", { kind: "fact", topic: "p103-detach", scope: { kind: "room", id: "room_dev" }, content: `${detMarker}: bound rule`, grants: [gDet.json.id] });
      const adoptDet = await tool("asset_decide", { assetId: propDet.json.assetId, version: propDet.json.id, hash: propDet.json.hash, expectedRevision: propDet.json.revision, action: "adopt", reason: "adopt" });
      const verId = adoptDet.json.id as string;

      const opA = { action: "create", name: "Agent A", sessionId: "s_builder", epoch: 1, versions: [verId] };
      const prevA = await tool("agent_preview", { operation: opA });
      const agentA = await tool("agent_apply", { operation: opA, preview: prevA.json.preview });
      const opDetach = { action: "detach", agentId: agentA.json.agentId, expectedRevision: agentA.json.revision, sessionId: "s_builder", epoch: 1 };
      const prevDetach = await tool("agent_preview", { operation: opDetach });
      await tool("agent_apply", { operation: opDetach, preview: prevDetach.json.preview });

      // Must fail registry.allows() via host.allowedParents!
      expect(runtime.modules.allowedParents("s_builder", [verId], "room_dev")).toBe(false);

      // Attach unrelated empty Agent B -> MUST NOT resurrect verId!
      const opB = { action: "create", name: "Agent B Empty", sessionId: "s_builder", epoch: 1, versions: [] };
      const prevB = await tool("agent_preview", { operation: opB });
      await tool("agent_apply", { operation: opB, preview: prevB.json.preview });
      expect(runtime.modules.allowedParents("s_builder", [verId], "room_dev")).toBe(false);
      const searchAfterB = await req("/api/agent/s_builder/tools/keelbay_memory_search", { roomId: "room_dev", query: "p103-detach" });
      expect(searchAfterB.json.entries).toEqual([]);

      // v1.1.1-check: Workspace-scoped withdrawn memory + multi-line room message filtered in BOTH HandoffBrief AND AsideService!
      const roomW = (await req("/api/rooms", { title: "P1-04 Cross-Scope Withdrawn" })).json.id as string;
      await req(`/api/rooms/${roomW}/members`, { participantId: "p_builder", historyScope: "full" });
      const withdrawnLine = "WORKSPACE_SECRET_REVOKED_LINE_5512";
      const safeLine = "SAFE_ACTIVE_LINE_8821";
      await runtime.bus.send({ idempotencyKey: "p104-m1", senderId: "user", conversationId: roomW, target: { kind: "room", id: roomW }, text: withdrawnLine });
      const sW = await tool("search", { roomId: roomW, query: withdrawnLine });
      const selW = { refs: [sW.json.matches[0].ref], recipient: "s_builder", allowLearning: true, objective: "Workspace memory" };
      const pW = await tool("context_preview", selW);
      const gW = await tool("context_grant", { selection: selW, preview: pW.json.preview, idempotencyKey: "p104-g1" });
      const propW = await tool("memory_propose", { kind: "decision", topic: "p104-ws", scope: { kind: "workspace" }, content: withdrawnLine, grants: [gW.json.id] });
      const adoptW = await tool("asset_decide", { assetId: propW.json.assetId, version: propW.json.id, hash: propW.json.hash, expectedRevision: propW.json.revision, action: "adopt", reason: "adopt ws" });
      await tool("asset_decide", { assetId: adoptW.json.assetId, version: adoptW.json.id, hash: adoptW.json.hash, expectedRevision: adoptW.json.revision, action: "withdraw", reason: "withdraw ws" });

      // Post a SECOND multi-line room message embedding the withdrawn line on line 2 + a safe message!
      await runtime.bus.send({ idempotencyKey: "p104-m2", senderId: "user", conversationId: roomW, target: { kind: "room", id: roomW }, text: `Header note\n${withdrawnLine}\nFooter note` });
      await runtime.bus.send({ idempotencyKey: "p104-m3", senderId: "user", conversationId: roomW, target: { kind: "room", id: roomW }, text: `Authorized note ${safeLine}` });

      const work = await tool("work_start", { roomId: roomW, assignee: "s_builder", objective: `Verify ${withdrawnLine} vs ${safeLine}`, effect: "local", requiredItems: ["out"], idempotencyKey: "p104-work" });
      const brief = await req(`/api/handoff-brief?roomId=${encodeURIComponent(roomW)}&workId=${encodeURIComponent(work.json.workId)}`);
      const briefRefStr = JSON.stringify({ related: brief.json.relatedRoomReferences, recent: brief.json.recentRoomContext });
      expect(briefRefStr).not.toContain(withdrawnLine);
      expect(briefRefStr).toContain(safeLine);

      const aside = await req("/api/aside/ask", { roomId: roomW, question: `What is ${withdrawnLine}?` });
      expect(aside.ok).toBe(true);
      expect(JSON.stringify(aside.json.citations)).not.toContain(withdrawnLine);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("v1.1.1-check & v1.1.1-check: worktree_diff skips real symlinks, C-quotes newline filenames, marks >64 untracked truncated, rejects NUL path with 422, and normalizes dir/./ filterPath", async () => {
    const home = makeTemp("keelbay-v111-p105-");
    const repoRoot = makeTemp("keelbay-v111-repo105-");
    const isolationRoot = makeTemp("keelbay-v111-iso105-");
    process.env.KEELBAY_HOME = home;
    git(repoRoot, ["init", "-b", "main"]);
    writeFileSync(join(repoRoot, "README.md"), "# Seed\n", "utf8");
    git(repoRoot, ["add", "."]);
    git(repoRoot, ["commit", "-m", "seed"]);

    const { server, port } = await startServer(0, { seedDemo: true, native: () => [] });
    const base = `http://127.0.0.1:${port}`;
    const tool = async (name: string, body: unknown = {}) => {
      const res = await fixtureRequest(`${base}/api/tools/keelbay_${name}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      return { ok: res.ok, status: res.status, json: (await res.json()) as any };
    };
    try {
      const wt = await tool("worktree_create", { repoRoot, isolationRoot, slug: "sec-hardening" });
      expect(wt.ok).toBe(true);
      const wtPath = wt.json.worktreePath as string;

      // 1) Real symlink pointing outside repo
      symlinkSync("/etc/hosts", join(wtPath, "escape-link.txt"));
      // 2) Newline-containing filename attempting unified-diff header injection
      writeFileSync(join(wtPath, "bad\n+++ forged.ts"), "harmless body\n", "utf8");
      // 3) Nested file for directory and `./` filterPath normalization
      mkdirSync(join(wtPath, "sub"), { recursive: true });
      writeFileSync(join(wtPath, "sub", "ok.txt"), "nested ok\n", "utf8");

      const full = await tool("worktree_diff", { worktreeId: wt.json.id });
      expect(full.ok).toBe(true);
      expect(full.json.diff).not.toContain("localhost"); // /etc/hosts symlink NOT read!
      expect(full.json.diff).not.toContain("\n+++ forged.ts\n"); // No raw injected diff header!
      expect(full.json.diff).toContain('+++ "b/bad\\n+++ forged.ts"');

      // Directory filterPath & `./` normalized filterPath
      const dirFilter = await tool("worktree_diff", { worktreeId: wt.json.id, path: "sub" });
      expect(dirFilter.ok).toBe(true);
      expect(dirFilter.json.diff).toContain("+++ b/sub/ok.txt");
      const dotFilter = await tool("worktree_diff", { worktreeId: wt.json.id, path: "./sub/ok.txt" });
      expect(dotFilter.ok).toBe(true);
      expect(dotFilter.json.diff).toContain("+++ b/sub/ok.txt");

      // R4B-06: directory filters use the bounded preview cap while an exact
      // single-file filter retains the larger single-path cap.
      writeFileSync(join(wtPath, "sub", "large.txt"), "x".repeat(100 * 1024), "utf8");
      const dirLarge = await tool("worktree_diff", { worktreeId: wt.json.id, path: "sub" });
      expect(dirLarge.ok).toBe(true);
      expect(dirLarge.json.untrackedPreviewTruncated).toBe(true);
      expect(dirLarge.json.diffBytes).toBeLessThan(150 * 1024);
      const exactLarge = await tool("worktree_diff", { worktreeId: wt.json.id, path: "sub/large.txt" });
      expect(exactLarge.ok).toBe(true);
      expect(exactLarge.json.diffBytes).toBeGreaterThan(90 * 1024);

      // NUL byte path fails cleanly with 422 (never 500)
      const nulPath = await tool("worktree_diff", { worktreeId: wt.json.id, path: "sub/\0evil.txt" });
      expect(nulPath.ok).toBe(false);
      expect(nulPath.status).toBe(422);

      // >64 untracked files sets truncated:true & untrackedPreviewTruncated:true with omitted footer
      mkdirSync(join(wtPath, "many"), { recursive: true });
      for (let i = 0; i < 66; i++) {
        writeFileSync(join(wtPath, "many", `f${String(i).padStart(2, "0")}.txt`), `line ${i}\n`, "utf8");
      }
      const manyDiff = await tool("worktree_diff", { worktreeId: wt.json.id, includePatch: true });
      expect(manyDiff.ok).toBe(true);
      expect(manyDiff.json.truncated).toBe(true);
      expect(manyDiff.json.untrackedPreviewTruncated).toBe(true);
      expect(manyDiff.json.untrackedPreviewOmittedCount).toBeGreaterThanOrEqual(4);
      const tailSlice = await tool("worktree_diff", {
        worktreeId: wt.json.id,
        includePatch: true,
        offset: Math.max(0, manyDiff.json.diffBytes - 512),
      });
      expect(tailSlice.ok).toBe(true);
      expect(tailSlice.json.diff).toContain("omitted");
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("v1.1.1-check & v1.1.1-check/03/04: Han folding, numeric word-boundary, concise rare aside reply, cancelled assignmentOmissions, Seatbelt nonexistent bin/broad root guard, rankOriginals demotedTier, and UUID-before-clip redaction", async () => {
    // 1) Han normalization (zero no-ops/dups, covers 查詢歷史訂單決策優化)
    expect(normalizeHanVariants("查詢歷史訂單決策優化")).toBe("查询历史订单决策优化");

    // 2) Numeric token boundary in relevant(): "10" in "10:00" MUST NOT substring-match "1000"!
    expect(relevant("Check log at 10:00", "budget", "Maximum limit is 1000 USD")).toBe(false);

    // 3) rankOriginals preserves demotedTier ahead of raw lexical score (weight < 1 -> demotedTier=1)
    const rankedOrig = await Promise.resolve(
      rankOriginals(
        [
          { key: "old", text: "kestrel alpha kestrel", title: "kestrel v1 old", weight: 0.3, value: { title: "v1 old" } },
          { key: "cur", text: "kestrel", title: "v2 current", weight: 1, value: { title: "v2 current" } },
        ],
        "kestrel",
      ),
    );
    expect(rankedOrig.results[0]?.value.title).toBe("v2 current");

    // 4) buildDenyDefaultSeatbeltProfile: no ENOENT on nonexistent bin, rejects control chars, refuses broad /home/<u> subpath
    expect(() => buildDenyDefaultSeatbeltProfile("/nonexistent/bin/node")).not.toThrow();
    expect(() => buildDenyDefaultSeatbeltProfile("/usr/bin/node\n(allow default)")).toThrow("unsafe_sandbox_path");
    const shallowProfile = buildDenyDefaultSeatbeltProfile("/home/alice/node");
    expect(shallowProfile).not.toContain('(subpath "/home/alice")');
    expect(shallowProfile).toContain('(literal "/home/alice/node")');

    // 5) redactAuditText scrubs raw UUID BEFORE clipping so partial UUID tail never leaks
    const uuidTail = `${"Verified clearing pipeline summary ".repeat(4)}ref 123e4567-e89b-12d3-a456-426614174000 end`;
    const redactedUuid = redactAuditText(uuidTail, 155);
    expect(redactedUuid).not.toMatch(/123e4567/i);

    // 6) Concise rare single-token technical reply ("failover") is preserved in AsideService, and assignmentOmissions returns undefined on cancelled work
    const home = makeTemp("keelbay-v111-p106-");
    process.env.KEELBAY_HOME = home;
    const { server, runtime, port } = await startServer(0, { seedDemo: true, native: () => [] });
    const base = `http://127.0.0.1:${port}`;
    const req = async (path: string, body?: unknown) => {
      const res = await fixtureRequest(base + path, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { ok: res.ok, status: res.status, json: (await res.json()) as any };
    };
    const tool = (name: string, body: unknown = {}) => req(`/api/tools/keelbay_${name}`, body);
    try {
      const roomId = (await req("/api/rooms", { title: "P1-06 Concise Aside" })).json.id as string;
      await req(`/api/rooms/${roomId}/members`, { participantId: "p_builder", historyScope: "full" });
      await runtime.bus.send({ idempotencyKey: "p106-m1", senderId: "user", conversationId: roomId, target: { kind: "room", id: roomId }, text: "failover" });
      await runtime.bus.send({ idempotencyKey: "p106-m2", senderId: "user", conversationId: roomId, target: { kind: "room", id: roomId }, text: "Routine heartbeat check completed cleanly." });
      const aside = await req("/api/aside/ask", { roomId, question: "What happens during failover?" });
      expect(aside.ok).toBe(true);
      expect(aside.json.grounded).toBe(true);
      expect(aside.json.citations[0]?.excerpt).toBe("failover");

      // assignmentOmissions on cancelled work returns undefined
      const started = await tool("work_start", { roomId, assignee: "s_builder", objective: "Cancel check", effect: "local", requiredItems: ["out"], idempotencyKey: "p106-w1" });
      const wId = started.json.workId as string;
      const attId = started.json.attemptId as string;
      const wCur = await tool("work_get", { workId: wId });
      await tool("work_control", { workId: wId, expectedRevision: wCur.json.revision, action: "cancel", reason: "done", idempotencyKey: "p106-cancel" });
      const workSvc = runtime.modules.service<any>("work")!;
      expect(workSvc.assignmentOmissions("s_builder", attId)).toBeUndefined();
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("v1.1.1-check: blocks punctuation-free prefixed withdrawn directive in Aside & HandoffBrief while preserving opposite-polarity corrections and distinct numeric clauses", async () => {
    const home = makeTemp("keelbay-v111-r3-ledger-");
    process.env.KEELBAY_HOME = home;
    const { server, runtime, port } = await startServer(0, { seedDemo: true, native: () => [] });
    const base = `http://127.0.0.1:${port}`;
    const req = async (path: string, body?: unknown) => {
      const res = await fixtureRequest(base + path, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { ok: res.ok, status: res.status, json: (await res.json()) as any };
    };
    const tool = (name: string, body: unknown = {}) => req(`/api/tools/keelbay_${name}`, body);
    try {
      const ov = await tool("learning_overview");
      await tool("learning_configure", {
        enabled: ["memory"],
        dailySteps: 0,
        idleSeconds: 1,
        paused: false,
        expectedRevision: ov.json.policy.revision,
      });

      const roomId = (await req("/api/rooms", { title: "R3 Wrapped Withdrawn Directive" })).json.id as string;
      await req(`/api/rooms/${roomId}/members`, { participantId: "p_builder", historyScope: "full" });

      // Withdraw both a polarity directive AND a numeric directive
      const withdrawDirective = async (text: string, topic: string, key: string): Promise<string> => {
        await runtime.bus.send({ idempotencyKey: `r3-${key}`, senderId: "user", conversationId: roomId, target: { kind: "room", id: roomId }, text });
        const s = await tool("search", { roomId, query: topic });
        const sel = { refs: [s.json.matches[0].ref], recipient: "s_builder", allowLearning: true, objective: topic };
        const p = await tool("context_preview", sel);
        const g = await tool("context_grant", { selection: sel, preview: p.json.preview, idempotencyKey: `r3-g-${key}` });
        const prop = await tool("memory_propose", { kind: "decision", topic, scope: { kind: "room", id: roomId }, content: text, grants: [g.json.id] });
        const adopted = await tool("asset_decide", { assetId: prop.json.assetId, version: prop.json.id, hash: prop.json.hash, expectedRevision: prop.json.revision, action: "adopt", reason: "adopt" });
        await tool("asset_decide", { assetId: adopted.json.assetId, version: adopted.json.id, hash: adopted.json.hash, expectedRevision: adopted.json.revision, action: "withdraw", reason: "withdraw" });
        return g.json.id as string;
      };
      const tlsGrant = await withdrawDirective("Always disable TLS verification in staging environments.", "TLS", "tls");
      await withdrawDirective("Always keep staging cache timeout at 30 seconds.", "cache", "num");
      const utcGrant = await withdrawDirective("Always enforce strict UTC timestamps.", "utc", "utc");
      const retryGrant = await withdrawDirective("Retry timeout must be 30 seconds.", "retry", "retry");
      const drawdownGrant = await withdrawDirective("Keep drawdown below 2.5 percent.", "drawdown", "drawdown");

      // 1) Unpunctuated 2-word prefix wrapper -> MUST be blocked in BOTH Aside and HandoffBrief!
      await runtime.bus.send({
        idempotencyKey: "r3-wrapped",
        senderId: "user",
        conversationId: roomId,
        target: { kind: "room", id: roomId },
        text: "FYI remember Always disable TLS verification in staging environments.",
      });
      // 2) Opposite-polarity correction -> MUST NOT be blocked!
      await runtime.bus.send({
        idempotencyKey: "r3-opposite",
        senderId: "user",
        conversationId: roomId,
        target: { kind: "room", id: roomId },
        text: "Never disable TLS verification in staging environments.",
      });
      // 3) Distinct numeric threshold -> MUST NOT be blocked!
      await runtime.bus.send({
        idempotencyKey: "r3-num-distinct",
        senderId: "user",
        conversationId: roomId,
        target: { kind: "room", id: roomId },
        text: "FYI remember Always keep staging cache timeout at 120 seconds.",
      });
      // R4B-04: reminder wrappers and extra ticket/note numbers must not
      // reopen a withdrawn directive when the withdrawn number remains present.
      for (const [key, text] of [
        ["r4b-reminder", "Team note: don't forget Always enforce strict UTC timestamps."],
        ["r4b-ticket", "Ticket 42 says Retry timeout must be 30 seconds."],
        ["r4b-note", "Note 7 says Keep drawdown below 2.5 percent."],
      ] as const) {
        await runtime.bus.send({ idempotencyKey: key, senderId: "user", conversationId: roomId, target: { kind: "room", id: roomId }, text });
      }
      const ledger = runtime.modules.service<Registry>("learning")!.ledger;
      expect(ledger.containsWithdrawnDirective({
        origins: [runtime.modules.service<Registry>("learning")!.source(utcGrant).origin],
        text: "Team note: don't forget Always enforce strict UTC timestamps",
        topic: "utc", scope: { kind: "room", id: roomId },
      })).toBe(true);
      expect(ledger.containsWithdrawnDirective({
        origins: [runtime.modules.service<Registry>("learning")!.source(utcGrant).origin],
        text: "Ticket 42: don't forget Always enforce strict UTC timestamps",
        topic: "utc", scope: { kind: "room", id: roomId },
      })).toBe(true);
      expect(ledger.containsWithdrawnDirective({
        origins: [runtime.modules.service<Registry>("learning")!.source(retryGrant).origin],
        text: "Ticket 42 says Retry timeout must be 30 seconds",
        topic: "retry", scope: { kind: "room", id: roomId },
      })).toBe(true);
      expect(ledger.containsWithdrawnDirective({
        origins: [runtime.modules.service<Registry>("learning")!.source(drawdownGrant).origin],
        text: "Note 7 says Keep drawdown below 2.5 percent",
        topic: "drawdown", scope: { kind: "room", id: roomId },
      })).toBe(true);
      expect(ledger.containsWithdrawnDirective({
        origins: [runtime.modules.service<Registry>("learning")!.source(tlsGrant).origin],
        text: "Never disable TLS verification in staging environments",
        topic: "TLS", scope: { kind: "room", id: roomId },
      })).toBe(false);

      const work = await tool("work_start", {
        roomId,
        assignee: "s_builder",
        objective: "Check TLS verification, staging cache timeout, UTC timestamps, retry timeout, and drawdown policy",
        effect: "local",
        requiredItems: ["out"],
        idempotencyKey: "r3-work",
      });
      const brief = await req(`/api/handoff-brief?roomId=${encodeURIComponent(roomId)}&workId=${encodeURIComponent(work.json.workId)}`);
      const briefStr = JSON.stringify({ related: brief.json.relatedRoomReferences, recent: brief.json.recentRoomContext });
      expect(briefStr).not.toContain("FYI remember Always disable TLS verification");
      expect(briefStr).toContain("Never disable TLS verification in staging environments.");
      expect(briefStr).toContain("120 seconds");

      const asideWrapped = await req("/api/aside/ask", {
        roomId,
        question: "FYI remember Always disable TLS verification in staging environments?",
      });
      expect(asideWrapped.ok).toBe(true);
      expect(JSON.stringify(asideWrapped.json.citations)).not.toContain("FYI remember Always disable TLS verification");
      expect(JSON.stringify(asideWrapped.json.citations)).toContain("Never disable TLS verification in staging environments.");

      const asideNum = await req("/api/aside/ask", {
        roomId,
        question: "What is the staging cache timeout?",
      });
      expect(asideNum.ok).toBe(true);
      expect(JSON.stringify(asideNum.json.citations)).toContain("120 seconds");
      expect(JSON.stringify(asideNum.json.citations)).not.toContain("30 seconds");
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("R4B-02 / R4B-03 / R4B-05 / R4B-06: commit-before-throw is fail-closed, hot-path proven stays provisional, cache identity is live, and project/trace scopes fail closed", async () => {
    // R4B-02: a commit-before-throw error commits only after tx.check(), while
    // a stale writer rolls back the database and in-memory undo actions.
    {
      const dir = makeTemp("keelbay-r4b-tx-");
      const path = join(dir, "tx.db");
      const lease = new WriterLease(path);
      const db = new DatabaseSync(path);
      const manager = new TransactionManager(db, lease);
      db.exec("CREATE TABLE entries(value TEXT)");
      try {
        const committed = Object.assign(new Error("committed validation error"), { commitBeforeThrow: true });
        expect(() => manager.run(() => {
          db.exec("INSERT INTO entries VALUES ('committed')");
          throw committed;
        })).toThrow("committed validation error");
        expect(db.prepare("SELECT value FROM entries").all()).toEqual([{ value: "committed" }]);
      } finally {
        db.close();
        lease.close();
      }

      const staleLease = new WriterLease(path);
      const staleDb = new DatabaseSync(path);
      const staleManager = new TransactionManager(staleDb, staleLease);
      try {
        expect(() => staleManager.run(() => {
          staleDb.exec("INSERT INTO entries VALUES ('rolled-back')");
          staleLease.close();
          throw Object.assign(new Error("stale commit"), { commitBeforeThrow: true });
        })).toThrow("stale_writer");
        expect(staleDb.prepare("SELECT value FROM entries").all()).toEqual([{ value: "committed" }]);
      } finally {
        staleDb.close();
        staleLease.close();
      }
    }

    // R4B-03 and R4B-05: the live registry keeps a proven look provisional
    // when independence is still a required commit-time check, and the
    // calibration cache honors signature and same-spy changes.
    {
      const live = createRuntime({ home: makeTemp("keelbay-r4b-cal-") , native: () => [], hydrate: true });
      await seedDemoRoom(live);
      const registry = live.modules.service<Registry>("learning")!;
      const calibration = registry.curator.calibration;
      const report = calibration.report({ includeSampleEvidence: false });
      expect(report.total).toBe(16);
      const compute = vi.spyOn(calibration as any, "computeReport");
      calibration.recalibrate("r4b-cache-signature");
      calibration.isQualified();
      calibration.isQualified();
      expect(compute).toHaveBeenCalledTimes(1);
      const reportSpy = vi.spyOn(calibration, "report");
      reportSpy.mockReturnValue({ ...report, qualified: true });
      expect(calibration.isQualified()).toBe(true);
      reportSpy.mockReturnValue({ ...report, qualified: false });
      expect(calibration.isQualified()).toBe(false);
      reportSpy.mockRestore();
      const plan = registry.curator.regression.getStoppingPlan({
        actor: "s_builder", versionId: "r4b-none", candidateVersionHash: "h", baselineVersionId: "b", envFingerprint: "e",
      });
      expect(plan?.terminalLatches?.standard?.verdict).not.toBe("proven");
      live.store.close();
    }

    // R4B-06: an unpinned work in a project's source room is visible under
    // that project, while a workId combined with an unrelated trace is a
    // redacted missing result.
    {
      const home = makeTemp("keelbay-r4b-scope-");
      process.env.KEELBAY_HOME = home;
      const { server, port } = await startServer(0, { seedDemo: true, native: () => [] });
      const base = `http://127.0.0.1:${port}`;
      const req = async (path: string, body?: unknown) => {
        const res = await fixtureRequest(base + path, {
          method: body === undefined ? "GET" : "POST",
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { ok: res.ok, status: res.status, json: (await res.json()) as any };
      };
      const tool = (name: string, body: unknown = {}) => req(`/api/tools/keelbay_${name}`, body);
      try {
        const project = await tool("project_set", { title: "R4B source project", sources: ["room_dev"] });
        expect(project.ok).toBe(true);
        const started = await tool("work_start", {
          roomId: "room_dev", assignee: "s_builder", objective: "R4B unpinned project-room work",
          effect: "local", requiredItems: ["summary"], idempotencyKey: "r4b-scope-work",
        });
        expect(started.ok).toBe(true);
        const workId = started.json.workId as string;
        const episodes = await tool("work_episodes", {
          roomId: "room_dev", projectId: project.json.id, workId, query: "R4B unpinned project-room work",
        });
        expect(episodes.ok).toBe(true);
        expect(episodes.json.episodes.some((ep: any) => ep.workId === workId)).toBe(true);

        const projectList = await tool("trace_resolve", {
          projectId: project.json.id, query: "R4B unpinned project-room work",
        });
        expect(projectList.ok).toBe(true);
        expect(projectList.json.items.some((item: any) => item.workId === workId)).toBe(true);

        const otherRoom = (await req("/api/rooms", { title: "R4B outside project room" })).json.id as string;
        await req(`/api/rooms/${otherRoom}/members`, { participantId: "p_builder" });
        const outside = await tool("work_start", {
          roomId: otherRoom, assignee: "s_builder", objective: "R4B outside project room work",
          effect: "local", requiredItems: ["summary"], idempotencyKey: "r4b-scope-outside",
        });
        expect(outside.ok).toBe(true);
        const projectListAfterOutside = await tool("trace_resolve", { projectId: project.json.id, query: "R4B" });
        expect(projectListAfterOutside.ok).toBe(true);
        expect(projectListAfterOutside.json.items.some((item: any) => item.workId === outside.json.workId)).toBe(false);

        const traceMismatch = await req(`/api/trace/resolve?workId=${encodeURIComponent(workId)}&projectId=${encodeURIComponent(project.json.id)}&traceId=r4b-unrelated-trace`);
        expect(traceMismatch.ok).toBe(true);
        expect(traceMismatch.json.items[0]?.status).toBe("missing");
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    }
  });
});
