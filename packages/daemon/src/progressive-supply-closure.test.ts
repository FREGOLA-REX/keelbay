import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { NativeTurnAdapter } from "@keelbay/adapters";
import { MemoryBus } from "@keelbay/core";
import { SqliteSnapshotStore } from "@keelbay/core/node";
import { credentialPath } from "@keelbay/mcp/local";
import { z } from "zod";
import { serializeWithMcpBudget } from "../../mcp/src/server.js";
import { storeArtifact } from "./artifacts.js";
import { fixtureRequest } from "../../../scripts/fixture-http.js";
import { Host } from "./modules/host.js";
import { Background } from "./modules/learning/background.js";
import { assess, buildSafetyPrompt, initialReview, research } from "./modules/learning/diagnosis.js";
import type { Registry } from "./modules/learning/registry.js";
import { readDispatched } from "./modules/work-guidance.js";
import { startServer } from "./server.js";

const dirs: string[] = [];
function makeTemp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("PT-SUPPLY — On-Demand Progressive Supply, Scoped Schemas & Zero Dispatch Leakage", () => {
  it("supply-check/P0-2/P0-5/P1-1/P1-2: scoped worker schema 6-9 KiB, work_get currentRecord+pagination, handoff_brief & audit <=14 KiB, and 0 m.dispatch leak", async () => {
    const home = realpathSync(makeTemp("keelbay-supply-p0-"));
    process.env.KEELBAY_HOME = home;
    const { server, runtime, port } = await startServer(0, { seedDemo: true, native: () => [] });
    const base = `http://127.0.0.1:${port}`;
    const owner = async (path: string, body?: unknown): Promise<{ ok: boolean; status: number; json: any }> => {
      const res = await fixtureRequest(base + path, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { ok: res.ok, status: res.status, json: await res.json() };
    };
    const tool = (name: string, body: unknown = {}) => owner(`/api/tools/keelbay_${name}`, body);
    try {
      // 1) supply-check: readDispatched must NEVER emit meta-probing "If keelbay_work_get accepts {}"
      expect(readDispatched).not.toContain("accepts {}");
      expect(readDispatched).toContain("keelbay_work_get");

      // Create dedicated room with s_lead (coordinator) + s_builder (worker)
      const roomId = (await owner("/api/rooms", { title: "Progressive Supply Audit" })).json.id as string;
      await owner(`/api/rooms/${roomId}/members`, { participantId: "p_lead" });
      await owner(`/api/rooms/${roomId}/members`, { participantId: "p_builder" });
      await owner("/api/access/work", {
        expectedRevision: runtime.modules.roomRevision(roomId),
        roomId,
        sessionId: "s_lead",
        delegate: true,
        auto: false,
        accept: true,
      });

      // Start a work item & exercise rework to generate multiple attempts
      const started = await tool("work_start", {
        roomId,
        assignee: "s_builder",
        objective: "Compute exact settlement fee ALPHA_SUPPLY_901",
        effect: "local",
        requiredItems: ["summary"],
        idempotencyKey: "sup-start-1",
      });
      expect(started.ok).toBe(true);
      const workId = started.json.workId as string;
      const att1 = started.json.attemptId as string;

      // 2) supply-check: Scoped Worker catalog with assignmentOmissions stays strictly <= 9 KiB (6-9 KiB target)
      const workSvc = runtime.modules.service<any>("work")!;
      const omit = workSvc.assignmentOmissions("s_builder", att1);
      const scopedWhitelist = [
        "keelbay_work_get",
        "keelbay_work_open",
        "keelbay_work_submit",
        "keelbay_read",
        "keelbay_search",
        "keelbay_room",
        "keelbay_artifact_get",
        "keelbay_artifact_put",
      ];
      const scopedCat = runtime.modules.catalog("s_builder", scopedWhitelist, "agent", omit, "work");
      const scopedNames = scopedCat.tools.map((t: { name: string }) => t.name).sort();
      expect(scopedNames).toEqual(["keelbay_read", "keelbay_search", "keelbay_work_get", "keelbay_work_open", "keelbay_work_submit"]);
      const scopedBytes = Buffer.byteLength(JSON.stringify(scopedCat.tools), "utf8");
      const unscopedBytes = Buffer.byteLength(
        JSON.stringify(runtime.modules.catalog("s_builder", [...runtime.modules.readTools("s_builder"), "keelbay_work_submit"]).tools),
        "utf8",
      );
      expect(scopedBytes).toBeGreaterThanOrEqual(4096);
      expect(scopedBytes).toBeLessThanOrEqual(9 * 1024);
      expect(scopedBytes).toBeLessThan(unscopedBytes * 0.5);
      // Verify unused optional fields were omitted on plain local author turn
      const openSchema = scopedCat.tools.find((t: { name: string }) => t.name === "keelbay_work_open")!.inputSchema as any;
      expect(openSchema.properties.table).toBeUndefined();
      const submitSchema = scopedCat.tools.find((t: { name: string }) => t.name === "keelbay_work_submit")!.inputSchema as any;
      expect(submitSchema.properties.attestations).toBeUndefined();
      expect(submitSchema.properties.blindDigest).toBeUndefined();
      expect(submitSchema.properties.candidateReviews).toBeUndefined();

      // Submit attempt 1, retry to attempt 2, submit attempt 2 -> creates superseded history!
      await owner("/api/agent/s_builder/tools/keelbay_work_submit", {
        workId,
        attemptId: att1,
        items: [{ name: "summary", text: "Draft 1 ALPHA_SUPPLY_901" }],
        idempotencyKey: "sup-sub-1",
      });
      const wAfter1 = await tool("work_get", { workId });
      const retry = await tool("work_dispatch", {
        workId,
        stepId: "s1",
        expectedRevision: wAfter1.json.revision,
        retryOf: att1,
        reason: "Rework to verify history pagination",
        idempotencyKey: "sup-retry-2",
      });
      expect(retry.ok).toBe(true);
      const att2 = retry.json.attemptId as string;
      await owner("/api/agent/s_builder/tools/keelbay_work_submit", {
        workId,
        attemptId: att2,
        items: [{ name: "summary", text: "Draft 2 final ALPHA_SUPPLY_901" }],
        idempotencyKey: "sup-sub-2",
      });

      // 3) supply-check: Agent keelbay_work_get({ workId }) defaults to compact currentRecord() (no full attempts[]/history[]/log[])
      //    and supports explicit paginated history (`includeHistory: true`), while owner HTTP retains full view!
      const ownerView = await tool("work_get", { workId });
      expect(Array.isArray(ownerView.json.attempts)).toBe(true);
      expect(ownerView.json.attempts.length).toBe(2);

      const workerDefault = await owner("/api/agent/s_builder/tools/keelbay_work_get", { workId });
      expect(workerDefault.ok).toBe(true);
      expect(workerDefault.json.attempts).toBeUndefined();
      expect(workerDefault.json.history).toBeUndefined();
      expect(workerDefault.json.log).toBeUndefined();
      expect(workerDefault.json.steps[0].attempt.id).toBe(att2);

      // Lead-owned work with 2 attempts -> verify coordinator default compact + opt-in paginated history
      const leadWork = await owner("/api/agent/s_lead/tools/keelbay_work_start", {
        roomId,
        assignee: "s_builder",
        objective: "Lead-owned rework history pagination BETA_HIST_202",
        effect: "local",
        requiredItems: ["note"],
        idempotencyKey: "lead-w-1",
      });
      expect(leadWork.ok).toBe(true);
      await owner("/api/agent/s_builder/tools/keelbay_work_submit", {
        workId: leadWork.json.workId,
        attemptId: leadWork.json.attemptId,
        items: [{ name: "note", text: "v1 output" }],
        idempotencyKey: "lead-s-1",
      });
      const leadGet1 = await owner("/api/agent/s_lead/tools/keelbay_work_get", { workId: leadWork.json.workId });
      const leadRetry = await owner("/api/agent/s_lead/tools/keelbay_work_dispatch", {
        workId: leadWork.json.workId,
        stepId: "s1",
        expectedRevision: leadGet1.json.revision,
        retryOf: leadWork.json.attemptId,
        reason: "Add details",
        idempotencyKey: "lead-r-2",
      });
      expect(leadRetry.ok).toBe(true);
      const leadCompact = await owner("/api/agent/s_lead/tools/keelbay_work_get", { workId: leadWork.json.workId });
      expect(leadCompact.json.attempts).toBeUndefined();
      expect(leadCompact.json.hasHistory).toBe(true);
      expect(leadCompact.json.historyCount).toBe(1);
      const leadPaged = await owner("/api/agent/s_lead/tools/keelbay_work_get", {
        workId: leadWork.json.workId,
        includeHistory: true,
        historyOffset: 0,
        historyLimit: 1,
      });
      expect(leadPaged.json.historicalAttempts).toHaveLength(1);
      expect(leadPaged.json.historicalAttempts[0].id).toBe(leadWork.json.attemptId);
      expect(leadPaged.json.historyTotal).toBe(1);
      expect(leadPaged.json.nextHistoryOffset).toBeNull();

      // 4) supply-check: Zero m.dispatch raw prompt leakage across ALL 3 retrieval surfaces (Aside, HandoffBrief, Search)
      const asideRes = await owner("/api/aside/ask", { roomId, question: "keelbay_work_get submission.arguments ALPHA_SUPPLY_901" });
      expect(asideRes.ok).toBe(true);
      const asideJson = JSON.stringify(asideRes.json);
      expect(asideJson).not.toContain("Call keelbay_work_get");
      expect(asideJson).not.toContain("accepts {}");

      const briefRes = await owner(`/api/handoff-brief?roomId=${encodeURIComponent(roomId)}`);
      expect(briefRes.ok).toBe(true);
      const briefStr = JSON.stringify(briefRes.json);
      expect(briefStr).not.toContain("Call keelbay_work_get");
      expect(briefStr).not.toContain("accepts {}");

      const searchRes = await owner("/api/agent/s_lead/tools/keelbay_search", { roomId, query: "keelbay_work_get" });
      expect(searchRes.ok).toBe(true);
      expect(searchRes.json.matches).toHaveLength(0);

      // 5) supply-check: HandoffBrief stays strictly <= 14 KiB even under 10 works + dense room chatter,
      //    and summaryTaint passes keelbay_handoff_brief_check with zero 422!
      for (let i = 0; i < 10; i += 1) {
        await owner(`/api/conversations/${roomId}/send`, {
          text: `Dense room chatter message ${i}: ` + `detail-${i}-`.repeat(60),
        });
        await tool("work_start", {
          roomId,
          assignee: "s_builder",
          objective: `Bulk brief stress work #${i}: ` + `spec-${i}-`.repeat(20),
          effect: "local",
          requiredItems: ["note"],
          idempotencyKey: `bulk-brief-${i}`,
        });
      }
      const heavyBrief = await owner(`/api/handoff-brief?roomId=${encodeURIComponent(roomId)}`);
      expect(heavyBrief.ok).toBe(true);
      const heavyBriefBytes = Buffer.byteLength(JSON.stringify(heavyBrief.json), "utf8");
      expect(heavyBriefBytes).toBeLessThanOrEqual(14 * 1024);
      expect(heavyBrief.json.objectives.length).toBeLessThanOrEqual(8);
      const taintCheck = await tool("handoff_brief_check", { summaryTaint: heavyBrief.json.summaryTaint });
      expect(taintCheck.ok).toBe(true);
      expect(taintCheck.json.tainted).toBe(false);

      // 6) supply-check: Agent audit_projection stays <= 14 KiB and serializeWithMcpBudget trims citations/items/markdown cleanly
      const agentAudit = await owner("/api/agent/s_lead/tools/keelbay_audit_projection", { workId: leadWork.json.workId, format: "both" });
      expect(agentAudit.ok).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(agentAudit.json), "utf8")).toBeLessThanOrEqual(14 * 1024);

      const bigCitationsPayload = {
        answerSummary: "Summary " + "x".repeat(4000),
        citations: Array.from({ length: 40 }, (_, idx) => ({
          kind: "message",
          messageId: `m_${idx}`,
          excerpt: `Citation body ${idx} ` + "a".repeat(600),
        })),
      };
      const budgeted = JSON.parse(serializeWithMcpBudget("keelbay_aside_ask", bigCitationsPayload));
      expect(budgeted.truncatedByBudget).toBe(true);
      expect(Array.isArray(budgeted.citations)).toBe(true);
      expect(budgeted.citations.length).toBeGreaterThan(0);
      expect(budgeted.citations.length).toBeLessThan(40);
      expect(Buffer.byteLength(JSON.stringify(budgeted), "utf8")).toBeLessThanOrEqual(16 * 1024);
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  it("supply-check & P0-4: worktree_diff summary-first + path/offset/maxBytes pagination <= 14 KiB, and RSI work-learning deduplicates unchanged rework inputs", async () => {
    const home = realpathSync(makeTemp("keelbay-supply-wt-"));
    process.env.KEELBAY_HOME = home;
    const repoParent = realpathSync(makeTemp("keelbay-supply-repo-"));
    const repoRoot = join(repoParent, "repo");
    const isoRoot = join(repoParent, "worktrees");
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(isoRoot, { recursive: true });
    const git = (args: string[], cwd = repoRoot) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    git(["init", "-b", "main"]);
    git(["config", "user.name", "Keelbay Test"]);
    git(["config", "user.email", "test@keelbay.local"]);
    writeFileSync(join(repoRoot, "big.txt"), "initial line\n", "utf8");
    writeFileSync(join(repoRoot, "small.txt"), "hello\n", "utf8");
    git(["add", "."]);
    git(["commit", "-m", "init"]);
    const baseCommit = git(["rev-parse", "HEAD"]);

    const { server, runtime, port } = await startServer(0, { seedDemo: true, native: () => [] });
    const base = `http://127.0.0.1:${port}`;
    const owner = async (path: string, body?: unknown): Promise<{ ok: boolean; status: number; json: any }> => {
      const res = await fixtureRequest(base + path, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { ok: res.ok, status: res.status, json: await res.json() };
    };
    const tool = (name: string, body: unknown = {}) => owner(`/api/tools/keelbay_${name}`, body);
    try {
      const created = await tool("worktree_create", {
        repoRoot,
        isolationRoot: isoRoot,
        slug: "supply-diff-page",
        boundSessionId: "s_builder",
      });
      expect(created.ok).toBe(true);
      const wtId = created.json.id as string;
      const wtPath = created.json.worktreePath as string;

      // Write a >24 KiB diff across big.txt (with UTF-8 CJK lines) + small.txt
      const bigBody = Array.from({ length: 450 }, (_, i) => `line-${String(i).padStart(4, "0")}: 核对结算金额 ${"x".repeat(45)}`).join("\n") + "\n";
      writeFileSync(join(wtPath, "big.txt"), bigBody, "utf8");
      writeFileSync(join(wtPath, "small.txt"), "hello world updated\n", "utf8");

      // Default MCP call on >8 KiB diff MUST switch to summary-first (diff: "", < 4 KiB total!)
      const summaryDiff = await tool("worktree_diff", { worktreeId: wtId });
      expect(summaryDiff.ok).toBe(true);
      expect(summaryDiff.json.patchIncluded).toBe(false);
      expect(summaryDiff.json.diff).toBe("");
      expect(summaryDiff.json.diffBytes).toBeGreaterThan(20_000);
      expect(summaryDiff.json.diffSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(summaryDiff.json.files.map((f: { path: string }) => f.path)).toEqual(["big.txt", "small.txt"]);
      expect(summaryDiff.json.nextOffset).toBe(0);
      expect(Buffer.byteLength(JSON.stringify(summaryDiff.json), "utf8")).toBeLessThan(4 * 1024);

      // Paged file slice MUST stay <= 14 KiB and reconstruct valid UTF-8 with zero replacement chars!
      const p1 = await tool("worktree_diff", { worktreeId: wtId, path: "big.txt", offset: 0, maxBytes: 4096 });
      expect(p1.ok).toBe(true);
      expect(p1.json.patchIncluded).toBe(true);
      expect(Buffer.byteLength(p1.json.diff, "utf8")).toBeLessThanOrEqual(4096);
      expect(p1.json.diff).not.toContain("\uFFFD");
      expect(typeof p1.json.nextOffset).toBe("number");
      expect(p1.json.nextOffset).toBeGreaterThan(0);

      const p2 = await tool("worktree_diff", { worktreeId: wtId, path: "big.txt", offset: p1.json.nextOffset, maxBytes: 4096 });
      expect(p2.ok).toBe(true);
      expect(p2.json.diff.length).toBeGreaterThan(0);
      expect(p2.json.diff).not.toContain("\uFFFD");
      expect(Buffer.byteLength(JSON.stringify(p2.json), "utf8")).toBeLessThanOrEqual(14 * 1024);

      // supply-check: Work learningTrace deduplicates identical >512B inputs across rework attempts
      const dedupRoom = (await owner("/api/rooms", { title: "Dedup Rework Trace Room" })).json.id as string;
      await owner(`/api/rooms/${dedupRoom}/members`, { participantId: "p_builder" });
      const repeatedContent = "DEDUP_UNIQUE_SPEC_HEADER\n" + "line of unchanged spec text 1234567890\n".repeat(40);
      const art = storeArtifact(runtime, {
        conversationId: dedupRoom,
        sender: runtime.bus.sessions.get("s_builder")!,
        content: Buffer.from(repeatedContent, "utf8"),
        name: "spec.txt",
        mime: "text/plain",
      });
      const sent = await owner(`/api/conversations/${dedupRoom}/send`, {
        text: "Please process attached spec.txt",
        artifactIds: [art.id],
      });
      const wStart = await tool("work_start", {
        roomId: dedupRoom,
        assignee: "s_builder",
        objective: "Analyze spec.txt",
        effect: "local",
        requiredItems: ["out"],
        inputs: [{ messageId: sent.json.message.id, revision: sent.json.message.revision, artifactId: art.id }],
        idempotencyKey: "dedup-w1",
      });
      expect(wStart.ok).toBe(true);
      const get1 = await owner("/api/agent/s_builder/tools/keelbay_work_get", { workId: wStart.json.workId });
      const inpRef = get1.json.steps[0].attempt.inputs[0].ref;
      await owner("/api/agent/s_builder/tools/keelbay_work_open", {
        workId: wStart.json.workId,
        attemptId: wStart.json.attemptId,
        ref: inpRef,
        format: "text",
      });
      await owner("/api/agent/s_builder/tools/keelbay_work_submit", {
        workId: wStart.json.workId,
        attemptId: wStart.json.attemptId,
        consumed: [inpRef],
        items: [{ name: "out", text: "attempt 1 result" }],
        idempotencyKey: "dedup-s1",
      });
      const wg1 = await tool("work_get", { workId: wStart.json.workId });
      const wRetry = await tool("work_dispatch", {
        workId: wStart.json.workId,
        stepId: "s1",
        expectedRevision: wg1.json.revision,
        retryOf: wStart.json.attemptId,
        reason: "Rework with same spec.txt",
        idempotencyKey: "dedup-r2",
      });
      const get2 = await owner("/api/agent/s_builder/tools/keelbay_work_get", { workId: wStart.json.workId });
      const inpRef2 = get2.json.steps[0].attempt.inputs[0].ref;
      await owner("/api/agent/s_builder/tools/keelbay_work_open", {
        workId: wStart.json.workId,
        attemptId: wRetry.json.attemptId,
        ref: inpRef2,
        format: "text",
      });
      await owner("/api/agent/s_builder/tools/keelbay_work_submit", {
        workId: wStart.json.workId,
        attemptId: wRetry.json.attemptId,
        consumed: [inpRef2],
        items: [{ name: "out", text: "attempt 2 improved result" }],
        idempotencyKey: "dedup-s2",
      });

      const workSvc = runtime.modules.service<any>("work")!;
      const trace = workSvc.learningTrace(wStart.json.workId, wRetry.json.attemptId);
      const inputSegs = trace.segments.filter((s: { phase: string }) => s.phase.includes("/input/"));
      expect(inputSegs).toHaveLength(2);
      expect(inputSegs[0].text).toContain("DEDUP_UNIQUE_SPEC_HEADER");
      expect(inputSegs[1].text).toContain("Unchanged duplicate of attempt-1/");
      expect(inputSegs[1].text.length).toBeLessThan(200);
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  it("release-check: real headless_resume turn scope mounts 0 learning tools when off (<=9 KiB) and mounts+authorizes keelbay_memory_search & keelbay_individual_assets when enabled", async () => {
    const home = realpathSync(makeTemp("keelbay-v4-sup01-"));
    process.env.KEELBAY_HOME = home;
    let activeTurnState: { sessionId: string; id: string; messageId: string; deliveryId: string } | undefined;

    // Mirror real NativeTurnAdapter lifecycle: inject() returns { ok: true, running: true } so MemoryBus
    // commits delivery + keeps turn bearer open while the simulated native CLI calls MCP HTTP endpoints.
    const fakeNative = Object.assign(Object.create(NativeTurnAdapter.prototype) as NativeTurnAdapter, {
      id: "fake-headless-native",
      capabilities: {
        channels: ["headless_resume"],
        canResume: true,
        supportsStreaming: false,
      },
      channelsFor: () => ["headless_resume"],
      canOfferResume: () => false,
      readiness: async () => ({ ready: true }),
      activeTurn: (s: { id: string }, id: string) =>
        activeTurnState && activeTurnState.sessionId === s.id && activeTurnState.id === id ? activeTurnState : undefined,
      activeTurnRunId: () => activeTurnState?.id,
      isRunning: () => Boolean(activeTurnState),
      interrupt: () => false,
      setProgressListener: () => {},
      workdirSlot: () => undefined,
      inject: async (
        session: { id: string },
        message: { id: string },
        _q: unknown,
        delivery: { id: string; submissionId?: string },
      ) => {
        const turn = delivery.submissionId!;
        activeTurnState = { sessionId: session.id, id: turn, messageId: message.id, deliveryId: delivery.id };
        return { ok: true as const, nativeMessageId: `native_${turn}`, running: true };
      },
    });

    const { server, runtime, port } = await startServer(0, { seedDemo: true, native: () => [fakeNative] });
    const baseUrl = `http://127.0.0.1:${port}`;
    const owner = async (path: string, body?: unknown): Promise<{ ok: boolean; status: number; json: any }> => {
      const res = await fixtureRequest(baseUrl + path, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { ok: res.ok, status: res.status, json: await res.json() };
    };
    const tool = (name: string, body: unknown = {}) => owner(`/api/tools/keelbay_${name}`, body);

    const probeActiveTurn = async () => {
      expect(activeTurnState).toBeDefined();
      const { sessionId, id: turn } = activeTurnState!;
      try {
        const credFile = credentialPath(home, baseUrl, sessionId, turn)!;
        const token = readFileSync(credFile, "utf8").trim();
        const headers = {
          Authorization: `Bearer ${token}`,
          "X-Keelbay-Turn": turn,
          "Content-Type": "application/json",
        };
        const catRes = await fetch(`${baseUrl}/api/agent/${sessionId}/tools`, { headers });
        expect(catRes.status).toBe(200);
        const catJson = (await catRes.json()) as { tools: Array<{ name: string }> };
        const wgRes = await fetch(`${baseUrl}/api/agent/${sessionId}/tools/keelbay_work_get`, {
          method: "POST",
          headers,
          body: JSON.stringify({}),
        });
        expect(wgRes.status).toBe(200);
        const wgJson = (await wgRes.json()) as {
          workId: string;
          steps: Array<{
            current?: string;
            attempt?: { id: string };
            submission?: { arguments?: { workId?: string; attemptId?: string } };
          }>;
        };
        const workId = wgJson.steps[0]?.submission?.arguments?.workId ?? wgJson.workId;
        const attemptId =
          wgJson.steps[0]?.submission?.arguments?.attemptId ??
          wgJson.steps[0]?.attempt?.id ??
          wgJson.steps[0]?.current;
        const memRes = await fetch(`${baseUrl}/api/agent/${sessionId}/tools/keelbay_memory_search`, {
          method: "POST",
          headers,
          body: JSON.stringify({ workId, attemptId, query: "fee", limit: 3 }),
        });
        const indRes = await fetch(`${baseUrl}/api/agent/${sessionId}/tools/keelbay_individual_assets`, {
          method: "POST",
          headers,
          body: JSON.stringify({ workId, attemptId, query: "fee" }),
        });
        return {
          catalogNames: catJson.tools.map((t) => t.name).sort(),
          catalogBytes: Buffer.byteLength(JSON.stringify(catJson.tools), "utf8"),
          memStatus: memRes.status,
          indStatus: indRes.status,
        };
      } finally {
        activeTurnState = undefined;
        runtime.bindings.endTurn(turn);
        await runtime.bus.reportExecution(sessionId, "idle");
      }
    };

    try {
      const builder = runtime.bus.sessions.get("s_builder")!;
      builder.adapterId = fakeNative.id;
      const roomId = (await owner("/api/rooms", { title: "Headless Scope Check" })).json.id as string;
      await owner(`/api/rooms/${roomId}/members`, { participantId: "p_builder" });

      // Phase A: Learning disabled -> 0 learning tools mounted, <= 9 KiB schema, 403 purpose_denied on recall
      const wOff = await tool("work_start", {
        roomId,
        assignee: "s_builder",
        objective: "Check headless_resume scope with learning disabled",
        effect: "local",
        requiredItems: ["out"],
        idempotencyKey: "sup01-off-1",
      });
      expect(wOff.ok).toBe(true);
      const offCheck = await probeActiveTurn();
      expect(offCheck.catalogNames).not.toContain("keelbay_memory_search");
      expect(offCheck.catalogNames).not.toContain("keelbay_individual_assets");
      expect(offCheck.catalogNames).not.toContain("keelbay_individual_review");
      expect(offCheck.catalogBytes).toBeLessThanOrEqual(9 * 1024);
      expect(offCheck.memStatus).toBe(403);
      expect(offCheck.indStatus).toBe(403);

      // Phase B: Learning enabled ["memory", "individual"] -> dynamically mounted AND callable (200 OK!)
      const cfg = await tool("learning_configure", {
        expectedRevision: 0,
        enabled: ["memory", "individual"],
        dailySteps: 24,
        idleSeconds: 1,
        paused: false,
      });
      expect(cfg.ok).toBe(true);
      const wOn = await tool("work_start", {
        roomId,
        assignee: "s_builder",
        objective: "Check headless_resume scope with memory+individual enabled",
        effect: "local",
        requiredItems: ["out"],
        idempotencyKey: "sup01-on-1",
      });
      expect(wOn.ok).toBe(true);
      const onCheck = await probeActiveTurn();
      expect(onCheck.catalogNames).toContain("keelbay_memory_search");
      expect(onCheck.catalogNames).toContain("keelbay_individual_assets");
      expect(onCheck.memStatus).toBe(200);
      expect(onCheck.indStatus).toBe(200);
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  it("release-check: >48 KiB study mounts BOTH keelbay_read AND learning_probe/learning_prompt on one scoped MCP server, and safety prompts match mounted tools with zero contradiction", async () => {
    // 1) Prompt-vs-transport consistency across all 4 capability combinations + assess/research/initialReview
    const pNone = buildSafetyPrompt({ hasOffloadedOriginals: false, hasStudyTools: false });
    const pReadOnly = buildSafetyPrompt({ hasOffloadedOriginals: true, hasStudyTools: false });
    const pStudyOnly = buildSafetyPrompt({ hasOffloadedOriginals: false, hasStudyTools: true });
    const pBoth = buildSafetyPrompt({ hasOffloadedOriginals: true, hasStudyTools: true });

    expect(pNone).toContain("use tools");
    expect(pReadOnly).toContain("keelbay_read");
    expect(pReadOnly).not.toContain("use tools");
    expect(pReadOnly).not.toContain("learning_probe");
    expect(pStudyOnly).toContain("learning_probe");
    expect(pStudyOnly).toContain("learning_prompt");
    expect(pStudyOnly).not.toContain("keelbay_read");
    expect(pBoth).toContain("keelbay_read");
    expect(pBoth).toContain("learning_probe");
    expect(pBoth).toContain("learning_prompt");
    expect(pBoth).not.toContain("use tools");
    expect(pBoth).not.toContain("ONLY the Keelbay MCP read-only tools learning_probe");

    const sampleRec = [{ ref: "S1", phase: "attempt-1/output/out", text: "sample output", version: "v1" }];
    const sampleLoss = {
      hard: 2,
      align: 0,
      eff: 0,
      proc: 0,
      cause: "practice" as const,
      mechanism: "rounding",
      finding: "rounded early",
      first: { ref: "S1", phase: "attempt-1/output/out", quote: "sample output" },
      counterevidence: [],
    };
    const assessPrompt = assess(sampleRec, undefined, [], { hasOffloadedOriginals: true }).prompt;
    expect(assessPrompt).toContain("keelbay_read");
    expect(assessPrompt).not.toContain("use tools");

    const studyPrompt = research(sampleRec, [sampleLoss], undefined, undefined, undefined, {
      hasOffloadedOriginals: true,
      hasStudyTools: true,
    }).prompt;
    expect(studyPrompt).toContain("keelbay_read");
    expect(studyPrompt).toContain("learning_probe");
    expect(studyPrompt).toContain("learning_prompt");
    expect(studyPrompt).not.toContain("ONLY the Keelbay MCP read-only tools learning_probe");

    const revPrompt = initialReview(
      sampleRec,
      { outcome: "abstain", why: "insufficient evidence" },
      undefined,
      undefined,
      { hasOffloadedOriginals: true },
    ).prompt;
    expect(revPrompt).toContain("keelbay_read");
    expect(revPrompt).not.toContain("use tools");

    // 2) Live Background.invoke execution when BOTH offloaded originals AND studyTools exist simultaneously:
    //    verify ONE scoped MCP server exposes all 3 tools and serves `keelbay_read` + `learning_prompt` live!
    const bus = new MemoryBus({ workspaceId: "ws_rsi01" });
    const dbPath = join(makeTemp("keelbay-rsi01-db-"), "rsi01.db");
    const store = new SqliteSnapshotStore(dbPath);
    const host = new Host(bus, store);
    host.mount({ name: "individual", install: () => {} });
    let capturedNames: string[] = [];
    let listedMcpTools: string[] = [];
    let readRecordText = "";
    let studyToolReply = "";
    let accepted = false;
    const neon = { provider: "antigravity" as const, model: "gemini-2.5-pro", effort: "high" as const };
    const bg = new Background(host, async (invocation) => {
      invocation.authorize("local-test-acct");
      capturedNames = [...(invocation.tools?.names ?? [])];
      expect(invocation.tools?.url).toBeTruthy();
      const client = new Client({ name: "rsi01-verifier", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(new URL(invocation.tools!.url));
      try {
        await client.connect(transport);
        const listed = await client.listTools();
        listedMcpTools = listed.tools.map((t) => t.name).sort();
        const readRes = await client.callTool({ name: "keelbay_read", arguments: { ref: "record-1" } });
        readRecordText = JSON.stringify(readRes);
        const promptRes = await client.callTool({ name: "learning_prompt", arguments: {} });
        studyToolReply = JSON.stringify(promptRes);
      } finally {
        await client.close();
      }
      return {
        ...neon,
        session: "sess_rsi01",
        turn: "turn_rsi01",
        text: JSON.stringify({ ok: true }),
        usage: { input: 100, output: 20 },
      };
    });
    try {
      bg.configure({
        expectedRevision: 0,
        enabled: ["individual"],
        dailySteps: 20,
        idleSeconds: 1,
        paused: false,
        models: {
          dailyCalls: 20,
          perRoot: 10,
          timeoutSeconds: 30,
          bindings: { learning_study: neon },
        },
      });
      bg.registerModel("learning_study", () => ({
        prompt: studyPrompt,
        originals: [{ ref: "offload-src-1", locator: "record-1", text: "OFFLOADED_RSI01_CANARY_4242" }],
        studyTools: () => [
          {
            name: "learning_probe",
            description: "Test probe",
            schema: z.strictObject({}),
            handler: () => ({ probe: "ok" }),
          },
          {
            name: "learning_prompt",
            description: "Test prompt",
            schema: z.strictObject({}),
            handler: () => ({ section: "STUDY_TOOL_CANARY_9090" }),
          },
        ],
        authority: { test: "rsi01" },
        accept: () => {
          accepted = true;
        },
      }));

      const req = {
        role: "learning_study" as const,
        mode: "individual" as const,
        refs: ["study/rsi01"],
        root: "root_rsi01",
        key: "key_rsi01",
      };
      const prev = bg.preview(req);
      store.command(bus, (tx) => {
        bg.schedule(tx, req, prev.preview, true);
      });
      bg.tick();
      for (let i = 0; i < 60 && !accepted; i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(accepted).toBe(true);
      expect(capturedNames.sort()).toEqual(["keelbay_read", "learning_probe", "learning_prompt"]);
      expect(listedMcpTools).toEqual(["keelbay_read", "learning_probe", "learning_prompt"]);
      expect(readRecordText).toContain("OFFLOADED_RSI01_CANARY_4242");
      expect(studyToolReply).toContain("STUDY_TOOL_CANARY_9090");
    } finally {
      bg.close();
      host.close();
      store.close();
    }
  });

  it("release-check & release-check: inlineOnly coordinator turns keep team_policies/preview/start and handoffs/handoff_update strictly symmetric, and research prompt aligns with canProbe=false", async () => {
    // 1) release-check: hasStudyTools=true with canProbe=false MUST mention learning_prompt and NEVER learning_probe!
    const noProbeSafety = buildSafetyPrompt({ hasStudyTools: true, canProbe: false, hasOffloadedOriginals: true });
    expect(noProbeSafety).toContain("keelbay_read");
    expect(noProbeSafety).toContain("learning_prompt");
    expect(noProbeSafety).not.toContain("learning_probe");
    const noProbeStudy = research(
      [{ ref: "S1", version: "v1", phase: "output", text: "Result text" }],
      [],
      undefined,
      undefined,
      undefined,
      { hasStudyTools: true, canProbe: false },
    ).prompt;
    expect(noProbeStudy).toContain("learning_prompt");
    expect(noProbeStudy).not.toContain("learning_probe");

    // 2) release-check: real inlineOnly (nativeResume.enabled=true) non-assignment turns!
    const home = realpathSync(makeTemp("keelbay-sup02-inline-"));
    process.env.KEELBAY_HOME = home;
    let activeTurnState:
      | { sessionId: string; id: string; messageId: string; deliveryId: string }
      | undefined;

    const fakeResumeNative = Object.assign(Object.create(NativeTurnAdapter.prototype) as NativeTurnAdapter, {
      id: "fake-inline-resume-native",
      capabilities: { channels: ["headless_resume"], canResume: true, supportsStreaming: false },
      channelsFor: () => ["headless_resume"],
      canOfferResume: () => true,
      readiness: async () => ({ ready: true }),
      activeTurn: (s: { id: string }, id: string) =>
        activeTurnState && activeTurnState.sessionId === s.id && activeTurnState.id === id ? activeTurnState : undefined,
      activeTurnRunId: () => activeTurnState?.id,
      isRunning: () => Boolean(activeTurnState),
      interrupt: () => false,
      setProgressListener: () => {},
      workdirSlot: () => undefined,
      inject: async (
        session: { id: string },
        message: { id: string },
        _q: unknown,
        delivery: { id: string; submissionId?: string },
      ) => {
        const turn = delivery.submissionId!;
        activeTurnState = { sessionId: session.id, id: turn, messageId: message.id, deliveryId: delivery.id };
        return { ok: true as const, nativeMessageId: `native_${turn}`, running: true };
      },
    });

    const { server, runtime, port } = await startServer(0, { seedDemo: true, native: () => [fakeResumeNative] });
    const baseUrl = `http://127.0.0.1:${port}`;
    const owner = async (path: string, body?: unknown): Promise<{ ok: boolean; status: number; json: any }> => {
      const res = await fixtureRequest(baseUrl + path, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { ok: res.ok, status: res.status, json: await res.json() };
    };

    const inspectTurnTools = async (opts?: { claimHandoffId?: string; probeTeamPolicies?: boolean }) => {
      expect(activeTurnState).toBeDefined();
      const { sessionId, id: turn } = activeTurnState!;
      try {
        const credFile = credentialPath(home, baseUrl, sessionId, turn)!;
        const token = readFileSync(credFile, "utf8").trim();
        const headers = {
          Authorization: `Bearer ${token}`,
          "X-Keelbay-Turn": turn,
          "Content-Type": "application/json",
        };
        const catRes = await fetch(`${baseUrl}/api/agent/${sessionId}/tools`, { headers });
        expect(catRes.status).toBe(200);
        const names = ((await catRes.json()) as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
        let handoffStatus: number | undefined;
        let teamPolStatus: number | undefined;
        if (opts?.probeTeamPolicies || names.includes("keelbay_team_policies")) {
          const r = await fetch(`${baseUrl}/api/agent/${sessionId}/tools/keelbay_team_policies`, {
            method: "POST",
            headers,
            body: JSON.stringify({ roomId }),
          });
          teamPolStatus = r.status;
        }
        if (opts?.claimHandoffId) {
          const r = await fetch(`${baseUrl}/api/agent/${sessionId}/tools/keelbay_handoff_update`, {
            method: "POST",
            headers,
            body: JSON.stringify({ handoffId: opts.claimHandoffId, action: "claim", idempotencyKey: "sup02-claim-1" }),
          });
          handoffStatus = r.status;
        }
        return { sessionId, names, handoffStatus, teamPolStatus };
      } finally {
        activeTurnState = undefined;
        runtime.bindings.endTurn(turn);
        await runtime.bus.reportExecution(sessionId, "idle");
      }
    };

    let roomId = "";
    try {
      const coord = runtime.bus.sessions.get("s_reviewer")!;
      coord.adapterId = fakeResumeNative.id;
      coord.nativeResume = { enabled: true, revision: 1 };
      const builder = runtime.bus.sessions.get("s_builder")!;
      builder.adapterId = fakeResumeNative.id;
      builder.nativeResume = { enabled: true, revision: 1 };

      roomId = (await owner("/api/rooms", { title: "SUP-02 Inline Symmetry Room" })).json.id as string;
      await owner(`/api/rooms/${roomId}/members`, { participantId: "p_reviewer" });
      await owner(`/api/rooms/${roomId}/members`, { participantId: "p_builder" });
      await owner(`/api/rooms/${roomId}/wake-mode`, { mode: "coordinator", coordinatorParticipantId: "p_reviewer" });
      // Grant delegate authority to s_reviewer in roomId
      const grantRes = await owner("/api/access/work", {
        expectedRevision: runtime.modules.roomRevision(roomId),
        roomId,
        sessionId: "s_reviewer",
        delegate: true,
        auto: true,
        accept: false,
      });
      expect(grantRes.ok).toBe(true);

      // Offer a real one-time handoff to s_reviewer so keelbay_handoff_update can be tested end-to-end
      const seedMsg = await owner(`/api/conversations/${roomId}/send`, {
        text: "Private handoff source fact: FEE_BPS = 5",
        mentions: [],
      });
      const sr = await owner("/api/tools/keelbay_search", { source: roomId, query: "FEE_BPS", limit: 5 });
      const ref = sr.json.matches.find((m: any) => m.messageId === seedMsg.json.message.id)?.ref;
      expect(ref).toBeTruthy();
      const handoffSel = { refs: [ref], recipient: "s_reviewer", objective: "SUP-02 handoff test", oneTime: true };
      const hPrev = await owner("/api/tools/keelbay_context_preview", handoffSel);
      const hGrant = await owner("/api/tools/keelbay_context_grant", {
        selection: handoffSel,
        preview: hPrev.json.preview,
        idempotencyKey: "sup02-hgrant-1",
      });
      expect(hGrant.ok).toBe(true);

      // A) Delegated coordinator on owner message -> team_policies + team_preview + team_start ALL mounted & symmetric;
      //    handoffs + handoff_update BOTH mounted & claiming succeeds (200 OK, NOT 403 purpose_denied)!
      await owner(`/api/conversations/${roomId}/send`, {
        text: "@reviewer Please coordinate this room task.",
        mentionParticipantIds: ["p_reviewer"],
      });
      const coordCheck = await inspectTurnTools({ claimHandoffId: hGrant.json.id });
      expect(coordCheck.sessionId).toBe("s_reviewer");
      expect(coordCheck.names).toContain("keelbay_team_policies");
      expect(coordCheck.names).toContain("keelbay_team_preview");
      expect(coordCheck.names).toContain("keelbay_team_start");
      expect(coordCheck.teamPolStatus).toBe(200);
      expect(coordCheck.names).toContain("keelbay_handoffs");
      expect(coordCheck.names).toContain("keelbay_handoff_update");
      expect(coordCheck.handoffStatus).toBe(200);

      // B) Non-delegated member (s_builder) on inlineOnly turn -> MUST NOT expose unreachable team_policies / team_preview / team_start!
      // Switch wake mode to swarm so mentioning @builder wakes s_builder directly rather than routing to coordinator s_reviewer.
      const swarmRes = await owner(`/api/rooms/${roomId}/wake-mode`, { mode: "swarm" });
      expect(swarmRes.ok).toBe(true);
      await owner(`/api/conversations/${roomId}/send`, {
        text: "@builder Quick status check.",
        mentionParticipantIds: ["p_builder"],
      });
      const builderCheck = await inspectTurnTools({ probeTeamPolicies: true });
      expect(builderCheck.sessionId).toBe("s_builder");
      expect(builderCheck.names).not.toContain("keelbay_team_policies");
      expect(builderCheck.names).not.toContain("keelbay_team_preview");
      expect(builderCheck.names).not.toContain("keelbay_team_start");
      expect(builderCheck.teamPolStatus).toBe(403);
      expect(builderCheck.names).toContain("keelbay_handoffs");
      expect(builderCheck.names).toContain("keelbay_handoff_update");
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  it("release-check & release-check: keelbay_team_start succeeds (200 OK) on both inlineOnly and codex-native delegated turns while failing closed (403) cross-room, and diagnosis prompt stays consistent with canProbe=false & empty studyToolsAvailable", async () => {
    // 1) release-check: diagnosis prompt & JSON symmetry
    const noProbeJson = research(
      [{ ref: "S1", version: "v1", phase: "output", text: "Result text" }],
      [],
      undefined,
      undefined,
      undefined,
      { hasStudyTools: true, canProbe: false, studyToolsAvailable: [{ feedback_ref: "R1", node: "s_builder" }] },
    ).prompt;
    expect(noProbeJson).toContain("learning_prompt");
    expect(noProbeJson).not.toContain("learning_probe");
    expect(noProbeJson).toContain('"maxProbes":0');
    expect(noProbeJson).not.toContain('"maxProbes":2');

    const emptyToolsPrompt = research(
      [{ ref: "S1", version: "v1", phase: "output", text: "Result text" }],
      [],
      undefined,
      undefined,
      undefined,
      { hasStudyTools: true, canProbe: true, studyToolsAvailable: [] },
    ).prompt;
    expect(emptyToolsPrompt).not.toContain("learning_probe");
    expect(emptyToolsPrompt).not.toContain("learning_prompt");
    expect(emptyToolsPrompt).not.toContain('"studyTools"');

    // 2) release-check: End-to-end HTTP POST /api/agent/:session/tools/keelbay_team_start
    //    across BOTH `inlineOnly` (nativeResume.enabled=true) AND `codex-native` (codexAccess.enabled=true)!
    const home = realpathSync(makeTemp("keelbay-v6-p1-01-"));
    process.env.KEELBAY_HOME = home;
    let activeTurnState:
      | { sessionId: string; id: string; messageId: string; deliveryId: string }
      | undefined;

    const mkFakeNative = (id: string) =>
      Object.assign(Object.create(NativeTurnAdapter.prototype) as NativeTurnAdapter, {
        id,
        capabilities: { channels: ["headless_resume"], canResume: true, supportsStreaming: false },
        channelsFor: () => ["headless_resume"],
        canOfferResume: () => true,
        readiness: async () => ({ ready: true }),
        activeTurn: (s: { id: string }, turnId: string) =>
          activeTurnState && activeTurnState.sessionId === s.id && activeTurnState.id === turnId ? activeTurnState : undefined,
        activeTurnRunId: () => activeTurnState?.id,
        isRunning: () => Boolean(activeTurnState),
        interrupt: () => false,
        setProgressListener: () => {},
        workdirSlot: () => undefined,
        inject: async (
          session: { id: string },
          message: { id: string },
          _q: unknown,
          delivery: { id: string; submissionId?: string },
        ) => {
          const turn = delivery.submissionId!;
          activeTurnState = { sessionId: session.id, id: turn, messageId: message.id, deliveryId: delivery.id };
          return { ok: true as const, nativeMessageId: `native_${turn}`, running: true };
        },
      });
    const fakeInlineNative = mkFakeNative("fake-v6-inline-native");
    const fakeCodexNative = mkFakeNative("codex-native");

    const { server, runtime, port } = await startServer(0, { seedDemo: true, native: () => [fakeInlineNative, fakeCodexNative] });
    const baseUrl = `http://127.0.0.1:${port}`;
    const owner = async (path: string, body?: unknown): Promise<{ ok: boolean; status: number; json: any }> => {
      const res = await fixtureRequest(baseUrl + path, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { ok: res.ok, status: res.status, json: await res.json() };
    };

    try {
      const coord = runtime.bus.sessions.get("s_reviewer")!;
      coord.provider = "codex";

      // Create Room A and Room B, both containing s_builder, s_lead, s_reviewer
      const roomA = (await owner("/api/rooms", { title: "Team Start Room A" })).json.id as string;
      const roomB = (await owner("/api/rooms", { title: "Team Start Room B" })).json.id as string;
      for (const rId of [roomA, roomB]) {
        for (const pId of ["p_builder", "p_lead", "p_reviewer"]) {
          await owner(`/api/rooms/${rId}/members`, { participantId: pId });
        }
        await owner(`/api/rooms/${rId}/wake-mode`, { mode: "coordinator", coordinatorParticipantId: "p_reviewer" });
        const gRes = await owner("/api/access/work", {
          expectedRevision: runtime.modules.roomRevision(rId),
          roomId: rId,
          sessionId: "s_reviewer",
          delegate: true,
          auto: true,
          accept: false,
        });
        expect(gRes.ok).toBe(true);
      }

      // Enable learning team mode & seed adopted room-scoped Team Policies in BOTH Room A and Room B
      const reg = runtime.modules.service<Registry>("learning")!;
      const curPol = (await owner("/api/tools/keelbay_learning_overview", {})).json.policy;
      const cfgRes = await owner("/api/tools/keelbay_learning_configure", {
        expectedRevision: curPol.revision,
        enabled: ["memory", "individual", "team"],
        dailySteps: 80,
        idleSeconds: 60,
        paused: false,
      });
      expect(cfgRes.ok).toBe(true);

      const mkPolicy = () => ({
        members: ["s_builder", "s_lead"],
        contracts: [
          {
            when: { fileAccess: "partitioned" },
            mode: "parallel" as const,
            primary: "s_builder",
            review: "independent" as const,
            duties: [
              { member: "s_builder", responsibility: "Shard 0", tools: ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit"], originals: [0] },
              { member: "s_lead", responsibility: "Shard 1", tools: ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit"], originals: [1] },
              { member: "s_reviewer", responsibility: "Verify combined", tools: ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit"], originals: [0, 1] },
            ],
            handoff: "Submit JSON result",
            disagreement: "Escalate missing evidence",
            refuse: "Refuse contradictions",
          },
        ],
      });

      const seedAdoptedTeamPolicy = async (targetRoom: string, tag: string) => {
        const msg = await owner(`/api/conversations/${targetRoom}/send`, { text: `Policy basis for ${tag}` });
        const sr = await owner("/api/tools/keelbay_search", { source: targetRoom, query: tag, limit: 5 });
        const ref = sr.json.matches.find((m: any) => m.messageId === msg.json.message.id)?.ref;
        const sel = { refs: [ref], source: targetRoom, recipient: "s_reviewer", allowLearning: true, objective: `Grant ${tag}` };
        const pv = await owner("/api/tools/keelbay_context_preview", sel);
        const gr = await owner("/api/tools/keelbay_context_grant", { selection: sel, preview: pv.json.preview, idempotencyKey: `grant-${tag}` });
        const proposed = await owner("/api/tools/keelbay_team_propose", {
          topic: `policy-${tag}`,
          scope: { kind: "room", id: targetRoom },
          grants: [gr.json.id],
          policy: mkPolicy(),
        });
        expect(proposed.ok).toBe(true);
        runtime.store.command(runtime.bus, (tx) => {
          reg.qualify("team", () => true);
          reg.commitChanges(tx, [{ target: reg.version(proposed.json.id)!, action: "adopt" }], `Adopt ${tag}`);
        });
        return proposed.json.id as string;
      };

      const teamAId = await seedAdoptedTeamPolicy(roomA, "roomA");
      const teamBId = await seedAdoptedTeamPolicy(roomB, "roomB");

      // Seed two input messages in Room A and Room B before switching s_reviewer onto fakeNative
      const inA0 = (await owner(`/api/conversations/${roomA}/send`, { text: "RoomA shard 0" })).json.message;
      const inA1 = (await owner(`/api/conversations/${roomA}/send`, { text: "RoomA shard 1" })).json.message;
      const inputsA = [
        { messageId: inA0.id, revision: inA0.revision },
        { messageId: inA1.id, revision: inA1.revision },
      ];
      const inB0 = (await owner(`/api/conversations/${roomB}/send`, { text: "RoomB shard 0" })).json.message;
      const inB1 = (await owner(`/api/conversations/${roomB}/send`, { text: "RoomB shard 1" })).json.message;
      const inputsB = [
        { messageId: inB0.id, revision: inB0.revision },
        { messageId: inB1.id, revision: inB1.revision },
      ];

      // Drain any setup FileInbox deliveries via official bus API before switching s_reviewer onto fakeInlineNative
      for (const u of runtime.bus.unreadDeliveries("s_reviewer")) {
        runtime.bus.acknowledgeDelivery({ deliveryId: u.delivery.id, sessionId: "s_reviewer" });
      }
      coord.adapterId = fakeInlineNative.id;
      await runtime.bus.reportExecution("s_reviewer", "idle");
      expect(activeTurnState).toBeUndefined();

      const runTurnTeamStartCheck = async (label: string) => {
        await owner(`/api/conversations/${roomA}/send`, {
          text: `@reviewer Launch governed team workflow (${label}).`,
          mentionParticipantIds: ["p_reviewer"],
        });
        expect(activeTurnState).toBeDefined();
        const { sessionId, id: turn } = activeTurnState!;
        expect(sessionId).toBe("s_reviewer");
        // Verify toolGuard is actively mounted for keelbay_team_start on BOTH inlineOnly and codexNative turns
        expect(runtime.bindings.toolGuard(turn, "keelbay_team_start", { version: teamAId })).toBeDefined();
        try {
          const credFile = credentialPath(home, baseUrl, sessionId, turn)!;
          const token = readFileSync(credFile, "utf8").trim();
          const headers = {
            Authorization: `Bearer ${token}`,
            "X-Keelbay-Turn": turn,
            "Content-Type": "application/json",
          };

          // 0) Connect MCP catalog first (sets inlineOnly scope.connected = true, just like real MCP bridge)
          const catRes = await fetch(`${baseUrl}/api/agent/${sessionId}/tools`, { headers });
          expect(catRes.status).toBe(200);
          const catNames = ((await catRes.json()) as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
          expect(catNames).toContain("keelbay_team_policies");
          expect(catNames).toContain("keelbay_team_preview");
          expect(catNames).toContain("keelbay_team_start");

          // 1) Same-room preview -> 200 OK
          const prevARes = await fetch(`${baseUrl}/api/agent/${sessionId}/tools/keelbay_team_preview`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              version: teamAId,
              objective: `Governed run ${label}`,
              facts: { fileAccess: "partitioned" },
              autoDispatch: false,
              inputs: inputsA,
            }),
          });
          expect(prevARes.status).toBe(200);
          const prevA = (await prevARes.json()) as { preview: string };

          // 2) Same-room keelbay_team_start -> MUST return 200 OK with valid workId (NO 403/422 Catch-22!)
          const startARes = await fetch(`${baseUrl}/api/agent/${sessionId}/tools/keelbay_team_start`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              version: teamAId,
              objective: `Governed run ${label}`,
              facts: { fileAccess: "partitioned" },
              autoDispatch: false,
              inputs: inputsA,
              preview: prevA.preview,
              idempotencyKey: `team-start-${label}-a`,
            }),
          });
          expect(startARes.status).toBe(200);
          const startedA = (await startARes.json()) as { workId?: string };
          expect(startedA.workId).toBeTruthy();

          // 3) Cross-room Team Policy (teamBId) during Room A turn -> MUST FAIL CLOSED with 403 turn_consent_changed!
          const prevBRes = await owner("/api/tools/keelbay_team_preview", {
            version: teamBId,
            objective: `Cross-room attempt ${label}`,
            facts: { fileAccess: "partitioned" },
            autoDispatch: false,
            inputs: inputsB,
          });
          expect(prevBRes.ok).toBe(true);
          const startBRes = await fetch(`${baseUrl}/api/agent/${sessionId}/tools/keelbay_team_start`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              version: teamBId,
              objective: `Cross-room attempt ${label}`,
              facts: { fileAccess: "partitioned" },
              autoDispatch: false,
              inputs: inputsB,
              preview: prevBRes.json.preview,
              idempotencyKey: `team-start-${label}-cross-b`,
            }),
          });
          const startBBody = await startBRes.json();
          expect({ status: startBRes.status, body: startBBody }).toEqual({
            status: 403,
            body: { error: "turn_consent_changed" },
          });
        } finally {
          activeTurnState = undefined;
          runtime.bindings.endTurn(turn);
          await runtime.bus.reportExecution(sessionId, "idle");
        }
      };

      // Mode A: inlineOnly (`nativeResume.enabled = true`)
      coord.nativeResume = { enabled: true, revision: 1 };
      await runTurnTeamStartCheck("inlineOnly");

      // Mode B: non-inlineOnly `codex-native` (`adapterId = "codex-native"`, `nativeResume.enabled = false`, `codexAccess.enabled = true`)
      coord.adapterId = fakeCodexNative.id;
      coord.nativeResume = { enabled: false, revision: 2 };
      const seat0 = runtime.modules.codexAccess(roomA, "s_reviewer")!;
      expect(seat0).toBeDefined();
      const codexGrant = await owner("/api/access/work", {
        expectedRevision: runtime.modules.roomRevision(roomA),
        roomId: roomA,
        sessionId: "s_reviewer",
        delegate: true,
        auto: true,
        accept: false,
        codex: { enabled: true, revision: seat0.revision },
      });
      expect(codexGrant.ok).toBe(true);
      await runTurnTeamStartCheck("codexNative");
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });
});
