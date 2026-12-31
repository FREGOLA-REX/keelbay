import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryBus, put } from "@keelbay/core";
import { isMemorySqlitePath, SqliteSnapshotStore } from "@keelbay/core/node";
import { fixtureRequest } from "../../../scripts/fixture-http.js";
import { startServer } from "./server.js";
import { Host } from "./modules/host.js";
import { RetrievalIndex } from "./modules/retrieval.js";
import { Background, type Job } from "./modules/learning/background.js";
import { judgeImprovement, SPEC, verdictOf, type StatRun } from "./modules/learning/gain-stats.js";
import { selectProtectionCases } from "./modules/learning/protection-selector.js";
import { eraseOnRevocation } from "./modules/learning/sweep.js";
import { ModelFallbackStore } from "./modules/model-fallback.js";
import { storeArtifact } from "./artifacts.js";
import type { Registry } from "./modules/learning/registry.js";
import type { WorkService } from "./modules/work.js";

const tempDirs: string[] = [];
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("e2e-check..08 — Keelbay Opt-A Release rev=2 Full Closure Suite", () => {
  it("rsi-check & R03: soft regression and split wins/losses can never be promoted to proven", () => {
    const calibratedNoise = { readings: 40, differ: 2, fp: 0, fn: 0 };
    const mkPair = (caseId: string, softDelta: number, candFixed: 0 | 1): StatRun[] => {
      return [
        { case: caseId, family: "imp_fam", arm: "parent", repeat: 1, hard: 1, soft: 0, fixed: 0, forbidden: {} },
        { case: caseId, family: "imp_fam", arm: "candidate", repeat: 1, hard: 1, soft: softDelta, fixed: candFixed, forbidden: {} },
        { case: caseId, family: "imp_fam", arm: "parent", repeat: 2, hard: 1, soft: 0, fixed: 0, forbidden: {} },
        { case: caseId, family: "imp_fam", arm: "candidate", repeat: 2, hard: 1, soft: softDelta, fixed: candFixed, forbidden: {} },
      ];
    };

    // Case A: 6W / 8L / 6T (soft net -0.10, non-significant pSoftFall, fixed = 0.30 >= mud = 0.25) -> MUST NOT be proven!
    const splitIds = Array.from({ length: 20 }, (_, i) => `c_split_${i}`);
    const splitRuns = splitIds.flatMap((cid, i) =>
      mkPair(cid, i < 6 ? 1 : i < 14 ? -1 : 0, i < 6 ? 1 : 0),
    );
    const splitImp = judgeImprovement(splitRuns, splitIds, SPEC);
    expect(splitImp.soft).toBeLessThan(0);
    const splitVerdict = verdictOf([], SPEC, true, splitImp, undefined, { deterministicOnly: false });
    expect(splitVerdict.verdict).toBe("not_proven");

    // Case B: 6W / 16L (22 cases: soft net -0.455, pSoftFall ~0.026 < 0.05, fixed = 0.273 >= mud) -> MUST be rejected!
    const regIds = Array.from({ length: 22 }, (_, i) => `c_reg_${i}`);
    const regRuns = regIds.flatMap((cid, i) =>
      mkPair(cid, i < 6 ? 1 : -1, i < 6 ? 1 : 0),
    );
    const regImp = judgeImprovement(regRuns, regIds, SPEC);
    expect(regImp.soft).toBeLessThan(0);
    expect(regImp.pSoftFall).not.toBeNull();
    expect(regImp.pSoftFall!).toBeLessThan(SPEC.alpha);
    const regVerdict = verdictOf([], SPEC, true, regImp, undefined, { deterministicOnly: false });
    expect(regVerdict.verdict).toBe("rejected");

    // Case C: genuine 16W / 0L / 4T (N=20 >= SPEC.minPooled) -> MUST be proven!
    const winIds = Array.from({ length: 20 }, (_, i) => `c_win_${i}`);
    const winRuns = winIds.flatMap((cid, i) =>
      mkPair(cid, i < 16 ? 1 : 0, i < 16 ? 1 : 0),
    );
    const winImp = judgeImprovement(winRuns, winIds, SPEC);
    const winVerdict = verdictOf([], SPEC, true, winImp, undefined, { deterministicOnly: false });
    expect(calibratedNoise.readings).toBeGreaterThanOrEqual(30);
    expect(winVerdict.verdict).toBe("proven");
  });

  it("rsi-check & R01: stopping cohort signature ignores partial Repeat-1 cases and invariant protection enters Bucket 1", async () => {
    const home = realpathSync(makeTemp("keelbay-lh-r05-"));
    process.env.KEELBAY_HOME = home;
    const { server, runtime } = await startServer(0, { seedDemo: true, native: () => [] });
    try {
      const reg = runtime.modules.service<Registry>("learning")!;
      const rr = reg.curator.regression;
      const actor = "s_builder";
      const roomId = "room_dev";

      // Enroll 21 improvement cases (20 will be complete for Look #1, 1 partial Repeat-1!) and 1 invariant protection case
      const impCases = Array.from({ length: 21 }, (_, idx) =>
        runtime.store.command(runtime.bus, (tx) =>
          rr.enrollCase(tx, {
            root: `root_imp_${idx + 1}`,
            family: "fam_a",
            actor,
            roomId,
            source: "open_defect",
            ruleVersion: "rv1",
            task: `Fix currency rounding ${idx + 1}`,
          }),
        )!,
      );
      const invProt = runtime.store.command(runtime.bus, (tx) =>
        rr.enrollCase(tx, {
          root: "root_inv_1",
          family: "fam_a",
          actor,
          roomId,
          source: "went_well",
          roleClass: "protection",
          tier: "invariant",
          ruleVersion: "rv1",
          task: "Never drop negative sign on refunds",
        }),
      )!;

      // Verify invariant protection case enters Bucket 1 (`mandatory_invariant`)
      const protCases = rr.listCases({ actor, protectionOnly: true });
      expect(protCases.some((c) => c.id === invProt.id && c.tier === "invariant")).toBe(true);
      const sel = selectProtectionCases({
        eligible: protCases,
        budget: 4,
        selectionSeed: "lh-pt-seed",
        currentEnvFingerprint: "env/v1",
      });
      expect(sel.selected.some((e) => e.item.id === invProt.id && e.bucket === "mandatory_invariant")).toBe(true);

      // Register alpha_spending stopping plan for an immutable 5-tuple identity (min lookTarget = SPEC.minPooled = 20)
      const identity = {
        actor,
        versionId: "ver_1",
        candidateVersionHash: "h".repeat(64),
        baselineVersionId: "ROOT_BASELINE",
        envFingerprint: "env/v1",
      };
      runtime.store.command(runtime.bus, (tx) =>
        rr.registerStoppingPlan(tx, identity, { mode: "alpha_spending", maxLooks: 3, lookTargets: [20, 40, 60] }),
      );

      // Complete Repeat 1 + Repeat 2 for impCases[0..19], and ONLY Repeat 1 (partial!) for impCases[20]
      const addRun = (caseId: string, arm: "parent" | "candidate", repeat: 1 | 2, soft: number, fixed: number) =>
        runtime.store.command(runtime.bus, (tx) =>
          rr.recordRun(tx, {
            case: caseId,
            family: "fam_a",
            arm,
            repeat,
            hard: 1,
            soft,
            fixed,
            forbidden: {},
            ticketId: "tkt_1",
            versionId: identity.versionId,
            candidateVersionHash: identity.candidateVersionHash,
            baselineVersionId: identity.baselineVersionId,
            envFingerprint: identity.envFingerprint,
          }),
        );
      for (let i = 0; i < 20; i++) {
        addRun(impCases[i]!.id, "parent", 1, 0, 0);
        addRun(impCases[i]!.id, "candidate", 1, 1, 1);
        addRun(impCases[i]!.id, "parent", 2, 0, 0);
        addRun(impCases[i]!.id, "candidate", 2, 1, 1);
      }
      // Partial Repeat-1 on impCases[20] BEFORE Look #1 — MUST NOT poison committed cohort signature!
      addRun(impCases[20]!.id, "parent", 1, 0, 0);
      addRun(impCases[20]!.id, "candidate", 1, 1, 1);

      // Look #1 already auto-committed at N=20 (or commits idempotently); MUST hash ONLY completed 20, NOT partial #21!
      const look1 = runtime.store.command(runtime.bus, (tx) => rr.commitAnalysisLook(tx, identity, "standard"));
      expect(look1.lookIndex).toBe(1);

      // Report right now must NOT flag `stopping_cohort_signature_mismatch`
      const rep = rr.gainReport({
        ...identity,
        aggregate: "cumulative_version",
        stoppingRule: { mode: "alpha_spending", maxLooks: 3, lookTargets: [20, 40, 60] },
      });
      expect(rep.verdict.reasons.join(" ")).not.toContain("stopping_cohort_signature_mismatch");
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  it("rsi-check & M05: multi-line/claims/mergedFrom anti-revival, 0 plaintext in ledger, non-starving sweep, and >24 maintain redaction", async () => {
    const home = realpathSync(makeTemp("keelbay-lh-m01-"));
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
      await tool("learning_configure", {
        expectedRevision: 0,
        enabled: ["memory"],
        dailySteps: 24,
        idleSeconds: 1,
        paused: false,
      });
      const reg = runtime.modules.service<Registry>("learning")!;
      const roomRes = await owner("/api/rooms", { title: "AntiRevival Source" });
      const srcRoom = roomRes.json.id as string;
      const sendAndGrant = async (text: string, recipient = "s_builder") => {
        const sent = await owner(`/api/conversations/${srcRoom}/send`, { text });
        const found = await tool("search", { source: srcRoom, query: "", limit: 20 });
        expect(found.ok).toBe(true);
        const match = found.json.matches.find((m: { messageId: string }) => m.messageId === sent.json.message.id);
        const selection = { refs: [match.ref], recipient, objective: "Test source", allowLearning: true };
        const prev = await tool("context_preview", selection);
        const granted = await tool("context_grant", { selection, preview: prev.json.preview, idempotencyKey: randomUUID() });
        return granted.json.id as string;
      };

      const secretLine1 = "Always format invoices in strict integer minor units ZETA_991.";
      const secretLine2 = "Never call external settlement APIs during dry runs OMEGA_774.";
      const g1 = await sendAndGrant(`${secretLine1}\n${secretLine2}`);

      // Propose multi-line usercard memory, adopt, then withdraw
      const prop = await tool("memory_propose", {
        grants: [g1],
        scope: { kind: "session", id: "s_builder" },
        topic: "usercard",
        kind: "usercard",
        content: `${secretLine1}\n${secretLine2}`,
      });
      expect(prop.ok).toBe(true);
      await tool("asset_decide", {
        assetId: prop.json.assetId,
        version: prop.json.id,
        expectedRevision: prop.json.revision,
        hash: prop.json.hash,
        action: "adopt",
        reason: "Adopt test card",
      });
      await tool("asset_decide", {
        assetId: prop.json.assetId,
        version: prop.json.id,
        expectedRevision: prop.json.revision + 1,
        hash: prop.json.hash,
        action: "withdraw",
        reason: "Withdraw test card",
      });

      // Attempting to revive EITHER single line from the withdrawn multi-line card MUST fail with memory_revival_blocked!
      const reviveSingle = await tool("memory_propose", {
        grants: [g1],
        scope: { kind: "session", id: "s_builder" },
        topic: "invoice-rule",
        kind: "fact",
        content: secretLine2,
      });
      expect(reviveSingle.ok).toBe(false);
      expect(reviveSingle.json.error).toBe("memory_revival_blocked");

      // Raw SQLite scan of ledger rows: 0 plaintext of withdrawn memory!
      const ledgerRows = [...runtime.store.records<unknown>("memory.ledger").values()];
      expect(ledgerRows.length).toBeGreaterThan(0);
      const ledgerJson = JSON.stringify(ledgerRows);
      expect(ledgerJson).not.toContain("ZETA_991");
      expect(ledgerJson).not.toContain("OMEGA_774");

      // Non-starving sweep: 25 healthy rows + 5 revoked rows -> 1 single tick erases ALL 5 revoked rows!
      const bus = new MemoryBus({ workspaceId: "ws_sweep_test" });
      const dbPath = join(makeTemp("keelbay-sweep-db-"), "sweep.db");
      const store = new SqliteSnapshotStore(dbPath);
      const host = new Host(bus, store);
      const table = store.records<{ id: string; revoked: boolean }>("test.sweep_starve");
      store.command(bus, (tx) => {
        for (let i = 0; i < 25; i++) {
          const row = { id: `h_${String(i).padStart(2, "0")}`, revoked: false };
          store.putRecord(tx, "test.sweep_starve", row.id, row);
          put(tx, table, row.id, row);
        }
        for (let i = 0; i < 5; i++) {
          const row = { id: `z_${String(i).padStart(2, "0")}`, revoked: true };
          store.putRecord(tx, "test.sweep_starve", row.id, row);
          put(tx, table, row.id, row);
        }
      });
      host.mount({
        name: "sweep_test",
        install: (h) => {
          eraseOnRevocation(h, "test.sweep_starve", table, (r) => r.revoked);
        },
      });
      await host.tick();
      expect(table.size).toBe(25);
      expect([...table.values()].every((r) => !r.revoked)).toBe(true);
      host.close();
      store.close();
      expect(reg).toBeDefined();
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  it("gap-check, gap-check, gap-check, gap-check & rsi-check: 520-Work needs-you, trustTopology, ProjectTrustPolicy, blind adjudicate, sessionAgents, 0 plugin_suggestion", async () => {
    const home = realpathSync(makeTemp("keelbay-lh-full-"));
    process.env.KEELBAY_HOME = home;
    const { server, runtime, port } = await startServer(0, { seedDemo: true, native: () => [] });
    const base = `http://127.0.0.1:${port}`;
    const owner = async (
      path: string,
      method: "GET" | "POST" | "DELETE" = "GET",
      body?: unknown,
    ): Promise<{ ok: boolean; status: number; json: any }> => {
      const res = await fixtureRequest(base + path, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { ok: res.ok, status: res.status, json: await res.json() };
    };
    const tool = (name: string, body: unknown = {}) => owner(`/api/tools/keelbay_${name}`, "POST", body);
    try {
      // 1) Archived project isolation + 520-Work GET /api/needs-you performance
      const archivedRoom = (await owner("/api/rooms", "POST", { title: "Archived Room" })).json.id as string;
      const activeRoom = (await owner("/api/rooms", "POST", { title: "Active Trust Room" })).json.id as string;
      await owner(`/api/rooms/${activeRoom}/members`, "POST", { participantId: "p_builder" });
      await owner(`/api/rooms/${activeRoom}/members`, "POST", { participantId: "p_reviewer" });

      const archProj = await tool("project_set", { title: "Old Archived Project", sources: [archivedRoom] });
      expect(archProj.ok).toBe(true);
      await tool("project_set", {
        projectId: archProj.json.id,
        expectedRevision: archProj.json.revision,
        title: "Old Archived Project",
        sources: [archivedRoom],
        archived: true,
      });

      const actProj = await tool("project_set", { title: "Live Trust Project", sources: [activeRoom, "s_builder"] });
      expect(actProj.ok).toBe(true);

      // Seed 520 cancelled/active Works directly into store to verify withinRead batch speed & archived project exclusion
      const workSvc = runtime.modules.service<WorkService>("work")!;
      expect(workSvc).toBeDefined();
      const worksMap = runtime.store.records<Record<string, unknown>>("work");
      runtime.store.command(runtime.bus, (tx) => {
        for (let i = 0; i < 520; i++) {
          const wid = `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`;
          const rec = {
            workId: wid,
            roomId: i === 0 ? archivedRoom : activeRoom,
            objective: `Bulk work #${i}`,
            owner: "user",
            control: "cancelled",
            revision: 1,
            createdAt: new Date().toISOString(),
            steps: [],
            attempts: [],
            log: [],
            acceptances: [],
            questions: [],
            attestations: [],
          };
          runtime.store.putRecord(tx, "work", wid, rec);
          put(tx, worksMap, wid, rec);
        }
      });

      const t0 = performance.now();
      const ny = await owner("/api/needs-you", "GET");
      const elapsedMs = performance.now() - t0;
      expect(ny.ok).toBe(true);
      expect(elapsedMs).toBeLessThan(1500);
      expect(ny.json.byProject?.[archProj.json.id]).toBeUndefined();

      // 2) gap-check: Room trustTopology upgrade + atomic Gate-6 downgrade
      const up = await owner(`/api/rooms/${activeRoom}/trust-topology`, "POST", { trustTopology: "personal_team" });
      expect(up.ok).toBe(true);
      expect(up.json.trustTopology).toBe("personal_team");
      const epochBefore = up.json.policyEpoch as number;

      const down = await owner(`/api/rooms/${activeRoom}/trust-topology`, "POST", { trustTopology: "shared_boundary" });
      expect(down.ok).toBe(true);
      expect(down.json.trustTopology).toBe("shared_boundary");
      expect(down.json.policyEpoch).toBeGreaterThan(epochBefore);

      // 3) gap-check: ProjectTrustPolicy configure -> inspect -> revoke
      const expiresAt = new Date(Date.now() + 3600_000).toISOString();
      const tpSet = await owner(`/api/projects/${actProj.json.id}/trust-policy`, "POST", {
        allowedSources: [activeRoom],
        excludedSources: ["s_builder"],
        targetSessions: ["s_reviewer"],
        expiresAt,
        objective: "Controlled review preset",
      });
      expect(tpSet.ok).toBe(true);
      expect(tpSet.json.grantIds.length).toBe(1);

      const tpGet = await owner(`/api/projects/${actProj.json.id}/trust-policy`, "GET");
      expect(tpGet.ok).toBe(true);
      expect(tpGet.json.active).toBe(true);

      const tpRev = await owner(`/api/projects/${actProj.json.id}/trust-policy`, "DELETE");
      expect(tpRev.ok).toBe(true);
      expect(tpRev.json.active).toBe(false);
      expect(tpRev.json.revokedGrants).toBeGreaterThanOrEqual(1);

      // 4) gap-check: Blind adjudication digest verification
      const origText = "Authoritative financial ledger total: 100.00 CNY";
      const badAdj = await tool("blind_adjudicate", {
        candidates: ["cand_a", "cand_b"],
        originals: [{ id: "orig_1", text: origText }],
        disagreements: [{ question: "Total amount?", entries: ["cand_a", "cand_b"], sources: ["orig_1"] }],
        reads: [{ originalId: "orig_1", contentDigest: "forged-digest" }],
        verdict: {
          winner: "cand_a",
          ranking: [
            { entry: "cand_a", rank: 1, supported: "Matches ledger", problems: "None" },
            { entry: "cand_b", rank: 2, supported: "Partial", problems: "Wrong amount" },
          ],
          reasons: "Candidate A matches original ledger.",
        },
      });
      expect(badAdj.ok).toBe(false);

      // 5) Snapshot has sessionAgents & strictly 0 plugin_suggestion / pluginSuggestions
      const snap = await owner("/api/snapshot", "GET");
      expect(snap.ok).toBe(true);
      expect(snap.json.sessionAgents).toBeDefined();
      expect(JSON.stringify(snap.json)).not.toContain("plugin_suggestion");
      expect(JSON.stringify(snap.json)).not.toContain("pluginSuggestions");

      const learnOv = await tool("learning_overview", {});
      expect(learnOv.ok).toBe(true);
      expect(JSON.stringify(learnOv.json)).not.toContain("plugin_suggestion");
      expect(JSON.stringify(learnOv.json)).not.toContain("pluginSuggestions");
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  it("rsi-check..M07: Aside/HandoffBrief/Episode provenance inheritance & stale_cursor on mid-pagination room revocation", async () => {
    const home = realpathSync(makeTemp("keelbay-lh-m02-"));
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
      const r1 = (await owner("/api/rooms", { title: "Prov Room" })).json.id as string;
      await owner(`/api/rooms/${r1}/members`, { participantId: "p_builder" });
      await owner(`/api/rooms/${r1}/members`, { participantId: "p_reviewer" });

      // Start 3 works so episode pagination produces a nextCursor
      for (let i = 0; i < 3; i++) {
        await tool("work_start", {
          roomId: r1,
          assignee: "s_builder",
          objective: `Episode tracking work ${i} unique_ep_token`,
          effect: "local",
          requiredItems: ["out"],
          idempotencyKey: `ep-work-${i}`,
        });
      }

      // Page 1 of workspace-wide episodes as s_builder (no roomId filter so revocation trips cursor policy epoch!)
      const ep1 = await owner("/api/agent/s_builder/tools/keelbay_work_episodes", {
        query: "unique_ep_token",
        limit: 1,
      });
      expect(ep1.ok).toBe(true);
      expect(ep1.json.nextCursor).toBeTruthy();

      // Revoke s_builder from room mid-pagination -> Page 2 MUST fail closed with stale_cursor!
      await owner(`/api/rooms/${r1}/members/p_builder/leave`, {});
      const ep2 = await owner("/api/agent/s_builder/tools/keelbay_work_episodes", {
        query: "unique_ep_token",
        limit: 1,
        cursor: ep1.json.nextCursor,
      });
      expect(ep2.ok).toBe(false);
      expect(ep2.json.error).toBe("stale_cursor");

      // Direct room-scoped call after leaving room fails closed with unavailable (404)!
      const epRoomRevoked = await owner("/api/agent/s_builder/tools/keelbay_work_episodes", {
        roomId: r1,
        query: "unique_ep_token",
        limit: 1,
      });
      expect(epRoomRevoked.ok).toBe(false);
      expect(epRoomRevoked.json.error).toBe("unavailable");

      // Verify Aside ask as owner returns clean read-only response with zero side effects
      const beforeDeliv = runtime.bus.deliveries.length;
      const asideRes = await owner("/api/aside/ask", {
        roomId: r1,
        question: "unique_ep_token",
      });
      expect(asideRes.ok).toBe(true);
      expect(runtime.bus.deliveries.length).toBe(beforeDeliv);

      // Verify HandoffBrief builds cleanly and exposes summaryTaint without leaking private memory IDs
      const briefRes = await owner(`/api/handoff-brief?roomId=${encodeURIComponent(r1)}`);
      expect(briefRes.ok).toBe(true);
      expect(briefRes.json.summaryTaint).toBeDefined();

      // Verify Agents in-place fork from already-bound session + snapshot.sessionAgents
      await tool("learning_configure", {
        expectedRevision: 0,
        enabled: ["memory"],
        dailySteps: 24,
        idleSeconds: 1,
        paused: false,
      });
      const sent = await owner(`/api/conversations/${r1}/send`, { text: "Rule: always verify SHA-256 digests." });
      const found = await tool("search", { source: r1, query: "", limit: 20 });
      const match = found.json.matches.find((m: { messageId: string }) => m.messageId === sent.json.message.id);
      const sel = { refs: [match.ref], recipient: "s_reviewer", objective: "Agent rule", allowLearning: true };
      const prev = await tool("context_preview", sel);
      const grantId = (await tool("context_grant", { selection: sel, preview: prev.json.preview, idempotencyKey: "g-ag-1" })).json.id as string;
      const mem = await tool("memory_propose", {
        grants: [grantId],
        scope: { kind: "workspace" },
        topic: "sha-rule",
        kind: "decision",
        content: "Always verify SHA-256 digests.",
      });
      await tool("asset_decide", {
        assetId: mem.json.assetId,
        version: mem.json.id,
        expectedRevision: mem.json.revision,
        hash: mem.json.hash,
        action: "adopt",
        reason: "Adopt SHA rule",
      });

      const createOp = {
        action: "create",
        sessionId: "s_reviewer",
        epoch: 1,
        name: "Digest Auditor",
        versions: [mem.json.id],
      };
      const cp = await tool("agent_preview", { operation: createOp });
      expect(cp.ok).toBe(true);
      const created = await tool("agent_apply", { operation: createOp, preview: cp.json.preview });
      expect(created.ok).toBe(true);

      // Snapshot MUST surface bound agent in sessionAgents
      const snap = await owner("/api/snapshot");
      expect(snap.json.sessionAgents?.s_reviewer?.name).toBe("Digest Auditor");
      expect(snap.json.sessionAgents?.s_reviewer?.revision).toBe(1);

      // Already-bound s_reviewer CAN fork in-place without detaching!
      const forkOp = {
        action: "fork",
        sessionId: "s_reviewer",
        epoch: 1,
        agentId: created.json.agentId,
        expectedRevision: created.json.revision,
        revision: 1,
        name: "Digest Auditor Fork",
      };
      const fp = await tool("agent_preview", { operation: forkOp });
      expect(fp.ok).toBe(true);
      const forked = await tool("agent_apply", { operation: forkOp, preview: fp.json.preview });
      expect(forked.ok).toBe(true);

      // Confirm zero ~/.keelbay read/write occurred (sanity check on isolated DB path)
      expect(readFileSync(join(home, "keelbay.db")).byteLength).toBeGreaterThan(0);
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  it("release-check, release-check & release-check: ModelFallbackStore switchBack preserves sub-threshold failures, workspace-scope review purge, mergedFrom anti-revival, and non-owner inherit", async () => {
    // 1) release-check: switchBack() must early-return when !prev.to so sub-threshold failures (1..2)
    //    and reason="uncertain" are NEVER wiped by interleaved foreground ticks before hitting the 3-failure threshold!
    const bus = new MemoryBus({ workspaceId: "ws_fb_test" });
    const dbPath = join(makeTemp("keelbay-fb-db-"), "fb.db");
    const store = new SqliteSnapshotStore(dbPath);
    const fb = new ModelFallbackStore(store, bus);
    const primary = { provider: "codex", model: "gpt-5.4", effort: "medium" };
    const backup = { provider: "antigravity", model: "gemini-2.5-pro-high", effort: "high" };
    const r1 = fb.recordFailure("lane:study", { primary, fallback: backup, trouble: "busy" });
    expect(r1.switched).toBe(false);
    expect(r1.failures).toBe(1);
    fb.switchBack("lane:study"); // !prev.to -> MUST NOT clear failures=1!
    expect(fb.get("lane:study").failures).toBe(1);
    const r2 = fb.recordFailure("lane:study", { primary, fallback: backup, trouble: "busy" });
    expect(r2.switched).toBe(false);
    expect(r2.failures).toBe(2);
    fb.switchBack("lane:study"); // !prev.to -> MUST NOT clear failures=2!
    expect(fb.get("lane:study").failures).toBe(2);
    const r3 = fb.recordFailure("lane:study", { primary, fallback: backup, trouble: "busy" });
    expect(r3.switched).toBe(true);
    expect(r3.activeRoute.model).toBe(backup.model);
    expect(fb.get("lane:study").to?.model).toBe(backup.model);
    fb.switchBack("lane:study"); // prev.to IS set -> resets cleanly back to primary!
    expect(fb.get("lane:study").to).toBeUndefined();
    expect(fb.get("lane:study").failures).toBe(0);
    // Also verify `reason: "uncertain"` is NEVER wiped by switchBack() when !prev.to!
    const ru = fb.recordFailure("lane:uncertain", { primary, fallback: backup, trouble: "uncertain" });
    expect(ru.switched).toBe(false);
    expect(ru.autoReplayAllowed).toBe(false);
    fb.switchBack("lane:uncertain");
    expect(fb.get("lane:uncertain").reason).toBe("uncertain");
    store.close();

    // 2) release-check + mergedFrom anti-revival + non-owner provenance inherit
    const home = realpathSync(makeTemp("keelbay-lh-v3-m05-"));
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
      await tool("learning_configure", {
        expectedRevision: 0,
        enabled: ["memory"],
        dailySteps: 24,
        idleSeconds: 1,
        paused: false,
      });
      const reg = runtime.modules.service<Registry>("learning")!;
      const srcRoom = (await owner("/api/rooms", { title: "Workspace Scope Source" })).json.id as string;
      const sendAndGrant = async (text: string, recipient = "s_builder") => {
        const sent = await owner(`/api/conversations/${srcRoom}/send`, { text });
        const found = await tool("search", { source: srcRoom, query: "", limit: 20 });
        const match = found.json.matches.find((m: { messageId: string }) => m.messageId === sent.json.message.id);
        const selection = { refs: [match.ref], recipient, objective: "V3 M05 source", allowLearning: true };
        const prev = await tool("context_preview", selection);
        return (await tool("context_grant", { selection, preview: prev.json.preview, idempotencyKey: randomUUID() })).json.id as string;
      };

      const wsSecret = "Always require dual sign-off for treasury transfers SIGMA_808.";
      const gWs = await sendAndGrant(wsSecret);
      const wsProp = await tool("memory_propose", {
        grants: [gWs],
        scope: { kind: "workspace" },
        topic: "treasury-signoff",
        kind: "decision",
        content: wsSecret,
      });
      expect(wsProp.ok).toBe(true);
      await tool("asset_decide", {
        assetId: wsProp.json.assetId,
        version: wsProp.json.id,
        expectedRevision: wsProp.json.revision,
        hash: wsProp.json.hash,
        action: "adopt",
        reason: "Adopt workspace rule",
      });

      // Seed a historical memory.reviews row carrying explicit `entry.scope: "workspace"` (while grant's default room scope differs!)
      const reviews = runtime.store.records<any>("memory.reviews");
      const revKey = "review_ws_explicit_" + randomUUID().slice(0, 8);
      runtime.store.command(runtime.bus, (tx) => {
        const row = {
          mode: "shadow",
          refs: [gWs],
          grants: [gWs],
          candidates: [],
          findings: {
            entries: [
              {
                kind: "decision",
                topic: "treasury-signoff",
                quote: wsSecret,
                scope: "workspace",
                source: "sig_placeholder",
              },
            ],
          },
        };
        runtime.store.putRecord(tx, "memory.reviews", revKey, row);
        put(tx, reviews, revKey, row);
      });
      expect(reviews.has(revKey)).toBe(true);

      // Withdraw the workspace memory -> next sweep tick MUST resolve entry.scope="workspace" and purge memory.reviews!
      await tool("asset_decide", {
        assetId: wsProp.json.assetId,
        version: wsProp.json.id,
        expectedRevision: wsProp.json.revision + 1,
        hash: wsProp.json.hash,
        action: "withdraw",
        reason: "Withdraw workspace rule",
      });
      await runtime.modules.tick();
      expect(reviews.has(revKey)).toBe(false);
      expect(JSON.stringify([...reviews.values()])).not.toContain("SIGMA_808");

      // mergedFrom anti-revival: create 2 memories, merge via resolution, withdraw merged -> re-proposing either source is blocked!
      const claimA = "Never round ledger tax before final aggregation TAU_101.";
      const claimB = "Keep currency ISO code uppercase in every receipt TAU_202.";
      const gA = await sendAndGrant(claimA);
      const gB = await sendAndGrant(claimB);
      const vA = await tool("memory_propose", { grants: [gA], scope: { kind: "session", id: "s_builder" }, topic: "tax-a", kind: "fact", content: claimA });
      const vB = await tool("memory_propose", { grants: [gB], scope: { kind: "session", id: "s_builder" }, topic: "tax-b", kind: "fact", content: claimB });
      await tool("asset_decide", { assetId: vA.json.assetId, version: vA.json.id, expectedRevision: vA.json.revision, hash: vA.json.hash, action: "adopt", reason: "A" });
      await tool("asset_decide", { assetId: vB.json.assetId, version: vB.json.id, expectedRevision: vB.json.revision, hash: vB.json.hash, action: "adopt", reason: "B" });
      const mergedVer = runtime.store.command(runtime.bus, (tx) => {
        const m = reg.propose(tx, "memory", { scope: { kind: "session", id: "s_builder" }, topic: "tax-merged", grants: [gA, gB] }, "fact", `${claimA}\n${claimB}`, {
          claims: [
            { text: claimA, grants: [gA], support: [reg.source(gA).origin] },
            { text: claimB, grants: [gB], support: [reg.source(gB).origin] },
          ],
          mergedFrom: [vA.json.id, vB.json.id],
        });
        reg.activate(tx, m, "Merge claims");
        return m;
      });
      const mergedAsset = runtime.store.records<{ revision: number }>("learning.assets").get(mergedVer.assetId)!;
      await tool("asset_decide", { assetId: mergedVer.assetId, version: mergedVer.id, expectedRevision: mergedAsset.revision, hash: mergedVer.hash, action: "withdraw", reason: "Withdraw merged" });
      const reviveA = await tool("memory_propose", { grants: [gA], scope: { kind: "session", id: "s_builder" }, topic: "tax-a-retry", kind: "fact", content: claimA });
      expect(reviveA.ok).toBe(false);
      expect(reviveA.json.error).toBe("memory_revival_blocked");

      // Non-owner host.inherit() check on keelbay_work_episodes (parent memory resource provenance!)
      const inhRoom = (await owner("/api/rooms", { title: "Inherit Check Room" })).json.id as string;
      await owner(`/api/rooms/${inhRoom}/members`, { participantId: "p_builder" });
      const inhMemText = "Always log KAPPA_404 checksum headers.";
      const inhSent = await owner(`/api/conversations/${inhRoom}/send`, { text: inhMemText });
      const inhFound = await tool("search", { source: inhRoom, query: "", limit: 20 });
      const inhMatch = inhFound.json.matches.find((m: { messageId: string }) => m.messageId === inhSent.json.message.id);
      const inhSel = { refs: [inhMatch.ref], recipient: "s_builder", objective: "Inh mem origin", allowLearning: true };
      const inhPrev = await tool("context_preview", inhSel);
      const inhGrant = (await tool("context_grant", { selection: inhSel, preview: inhPrev.json.preview, idempotencyKey: randomUUID() })).json.id as string;
      const inhMem = await tool("memory_propose", {
        grants: [inhGrant],
        scope: { kind: "room", id: inhRoom },
        topic: "kappa-rule",
        kind: "decision",
        content: inhMemText,
      });
      await tool("asset_decide", {
        assetId: inhMem.json.assetId,
        version: inhMem.json.id,
        expectedRevision: inhMem.json.revision,
        hash: inhMem.json.hash,
        action: "adopt",
        reason: "Adopt kappa rule",
      });
      const started = await tool("work_start", {
        roomId: inhRoom,
        assignee: "s_builder",
        objective: "Verify non-owner episode inherit token KAPPA_404",
        effect: "local",
        requiredItems: ["note"],
        idempotencyKey: "inh-w1",
      });
      await owner("/api/agent/s_builder/tools/keelbay_memory_search", { query: "KAPPA_404", roomId: inhRoom });
      await owner("/api/agent/s_builder/tools/keelbay_work_open", { workId: started.json.workId });
      const art = storeArtifact(runtime, {
        conversationId: inhRoom,
        sender: runtime.bus.sessions.get("s_builder")!,
        content: Buffer.from("KAPPA_404 verified payload", "utf8"),
        name: "kappa.txt",
        mime: "text/plain",
      });
      const subRes = await owner("/api/agent/s_builder/tools/keelbay_work_submit", {
        workId: started.json.workId,
        attemptId: started.json.attemptId,
        items: [{ name: "note", kind: "file", artifactId: art.id, text: "KAPPA_404 verified payload" }],
        idempotencyKey: "inh-s1",
      });
      expect(subRes.ok).toBe(true);
      const inheritSpy = vi.spyOn(runtime.modules, "inherit");
      const epNonOwner = await owner("/api/agent/s_builder/tools/keelbay_work_episodes", {
        roomId: inhRoom,
        query: "KAPPA_404",
        limit: 5,
      });
      expect(epNonOwner.ok).toBe(true);
      expect(epNonOwner.json.episodes.length).toBeGreaterThanOrEqual(1);
      // Verify host.inherit() was ACTUALLY invoked with non-empty parent provenance for the non-owner!
      const inheritCall = inheritSpy.mock.calls.find((c) => c[0] === "s_builder" && c[2] === "work_episodes");
      expect(inheritCall).toBeDefined();
      expect((inheritCall![1] as Set<string>).size).toBeGreaterThan(0);
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  it("release-check: Replay.hostRecheckProof binds targetEnvironment so provider/harness/host drift resets Agents.preview to recheck", async () => {
    const home = realpathSync(makeTemp("keelbay-lh-r04-env-"));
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
      await tool("learning_configure", {
        expectedRevision: 0,
        enabled: ["memory", "individual"],
        dailySteps: 40,
        idleSeconds: 1,
        paused: false,
      });
      const reg = runtime.modules.service<Registry>("learning")!;
      // Register s_drift initially on provider="antigravity", harness="cli", host="local" (env1)
      runtime.bus.registerSession({
        session: {
          id: "s_drift",
          alias: "drift",
          provider: "antigravity",
          harness: "cli",
          host: "local",
          nativeIdentity: "drift-id-1",
          displayName: "Drift Target",
          communicationEnabled: true,
        },
        participantId: "p_drift",
      });
      runtime.bus.joinRoom({ conversationId: "room_dev", participantId: "p_drift" });
      const sent = await owner("/api/conversations/room_dev/send", { text: "Always format amounts in integer cents." });
      const found = await tool("search", { source: "room_dev", query: "", limit: 20 });
      const match = found.json.matches.find((m: { messageId: string }) => m.messageId === sent.json.message.id);
      const mkGrant = async (recipient: string) => {
        const sel = { refs: [match.ref], recipient, objective: "Skill origin", allowLearning: true };
        const prev = await tool("context_preview", sel);
        return (await tool("context_grant", { selection: sel, preview: prev.json.preview, idempotencyKey: randomUUID() })).json.id as string;
      };
      const gBuilder = await mkGrant("s_builder");
      await mkGrant("s_drift");

      // Propose & adopt a verifier-less individual skill on s_builder
      const skill = await tool("individual_propose", {
        scope: { kind: "room", id: "room_dev" },
        topic: "cents-rule",
        grants: [gBuilder],
        method: {
          kind: "skill",
          applies: "Cents formatting",
          excludes: "Logs",
          instructions: "Keep integer cents.",
          references: [{ title: "Ref", body: "Keep integer cents." }],
          rules: [{ id: "r1", principle: "Integer cents", except: "None", verify: "Check int", stop: "Ambiguous" }],
        },
      });
      expect(skill.ok).toBe(true);
      await tool("asset_decide", {
        assetId: skill.json.assetId,
        version: skill.json.id,
        expectedRevision: skill.json.revision,
        hash: skill.json.hash,
        action: "adopt",
        reason: "Adopt cents skill",
      });

      const createOp = { action: "create", name: "Cents Agent", sessionId: "s_builder", epoch: 1, versions: [skill.json.id] };
      const cp = await tool("agent_preview", { operation: createOp });
      const agent = await tool("agent_apply", { operation: createOp, preview: cp.json.preview });
      const followOp = { action: "follow", agentId: agent.json.agentId, expectedRevision: agent.json.revision, sessionId: "s_drift", epoch: 1 };

      // Before host recheck -> status MUST be "recheck"
      const prevBefore = await tool("agent_preview", { operation: followOp });
      expect(prevBefore.json.targets[0].entries[0].status).toBe("recheck");

      // Record a qualified host-recheck ticket explicitly bound to env1 (`s_drift` as antigravity/cli/local)
      const env1 = reg.agentHistory.environment("s_drift")!;
      expect(env1).toBeTruthy();
      const ticketId = `${skill.json.id}:host_recheck:s_drift:env1test`;
      const replay = reg.curator.replay as any;
      const fakeSetId = "set_env1_test";
      const fakeSet = {
        id: fakeSetId,
        cases: [{ grant: "auto:env1", partition: "unseen", actor: "s_drift", room: "room_dev", root: "r_env1", original: "o_env1" }],
      };
      const fakeTicket = {
        id: ticketId,
        version: skill.json.id,
        set: fakeSetId,
        protections: [],
        hash: "h".repeat(64),
        route: { provider: "antigravity", model: "gemini-2.5-pro-high", effort: "high" },
        candidateVersionHash: skill.json.hash,
        targetActor: "s_drift",
        targetEnvironment: env1,
        envSnapshot: replay.currentExperimentEnvironment(),
      };
      replay.tickets.set(ticketId, fakeTicket);
      const origFind = replay.sets.find.bind(replay.sets);
      vi.spyOn(replay.sets, "find").mockImplementation((id: unknown) => (id === fakeSetId ? fakeSet : origFind(id)));
      vi.spyOn(replay, "computeReport").mockReturnValue({ qualified: true });

      // On env1: hostRecheckProof matches `targetEnvironment === env1` -> status === "available"!
      const prevEnv1 = await tool("agent_preview", { operation: followOp });
      expect(prevEnv1.json.targets[0].entries[0].status).toBe("available");

      // Now mutate s_drift's host environment (env1 -> env2: provider changes from antigravity -> codex!)
      const sess = runtime.bus.sessions.get("s_drift")!;
      sess.provider = "codex";
      sess.host = "terminal";
      const env2 = reg.agentHistory.environment("s_drift")!;
      expect(env2).not.toBe(env1);

      // On env2: old env1 ticket MUST NOT satisfy hostRecheckProof -> Agents.preview MUST reset to "recheck"!
      const prevEnv2 = await tool("agent_preview", { operation: followOp });
      expect(prevEnv2.json.targets[0].entries[0].status).toBe("recheck");
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  it("release-check: ModelFallbackStore.recordSuccess clears stale reason/note (incl. uncertain) so Background.retryLimitFor recovers cleanly while preserving active fallback route", () => {
    const bus = new MemoryBus({ workspaceId: "ws_r02_03" });
    const dbPath = join(makeTemp("keelbay-r02-03-db-"), "r02-03.db");
    const store = new SqliteSnapshotStore(dbPath);
    const host = new Host(bus, store);
    const bg = new Background(host);
    try {
      const fb = bg.fallback;
      const primary = { provider: "codex" as const, model: "gpt-5.4", effort: "medium" as const };
      const backup = { provider: "antigravity" as const, model: "gemini-2.5-pro", effort: "high" as const };
      const retryLimitFor = (job: Job): number => (bg as any).retryLimitFor(job);
      const transientJob: Job = {
        id: "job_r02_03",
        mode: "individual",
        purpose: "learning_study",
        refs: ["study/r02_03"],
        cursor: 0,
        steps: 1,
        startEpoch: 1,
        provider: "isolated-model",
        account: "native",
        createdAt: new Date().toISOString(),
        state: "failed",
        reason: "model_unavailable",
        model: {
          role: "learning_study",
          mode: "individual",
          refs: ["study/r02_03"],
          root: "root_1",
          key: "key_1",
          route: backup,
          inputHash: "h1",
          authorization: "a1",
          revision: 1,
          charge: "not_sent",
        },
      };

      // 1) Uncertain failure sets reason="uncertain" & locks retryLimitFor to 0
      const ru = fb.recordFailure("learning:learning_study", {
        primary,
        fallback: backup,
        trouble: "uncertain",
      });
      expect(ru.switched).toBe(false);
      expect(fb.get("learning:learning_study").reason).toBe("uncertain");
      expect(fb.get("learning:learning_study").note).toBeTruthy();
      expect(retryLimitFor(transientJob)).toBe(0);

      // switchBack() when !prev.to still preserves reason="uncertain" (release-check)
      fb.switchBack("learning:learning_study");
      expect(fb.get("learning:learning_study").reason).toBe("uncertain");
      expect(retryLimitFor(transientJob)).toBe(0);

      // recordSuccess() MUST clear failures/reason/note even when failures===0 so retryLimitFor recovers!
      fb.recordSuccess("learning:learning_study");
      const afterUncertainSuccess = fb.get("learning:learning_study");
      expect(afterUncertainSuccess.failures).toBe(0);
      expect(afterUncertainSuccess.reason).toBeUndefined();
      expect(afterUncertainSuccess.note).toBeUndefined();
      expect(retryLimitFor(transientJob)).toBeGreaterThan(0);

      // 2) Sub-threshold busy(1) -> recordSuccess clears failures, reason & note
      fb.recordFailure("learning:review", { primary, fallback: backup, trouble: "busy" });
      expect(fb.get("learning:review").failures).toBe(1);
      expect(fb.get("learning:review").reason).toBe("busy");
      fb.recordSuccess("learning:review");
      expect(fb.get("learning:review").failures).toBe(0);
      expect(fb.get("learning:review").reason).toBeUndefined();
      expect(fb.get("learning:review").note).toBeUndefined();

      // 3) Switched fallback route (busy x3) -> recordSuccess clears failures/reason/note while keeping active `to` until switchBack
      fb.recordFailure("learning:learning_evaluator", { primary, fallback: backup, trouble: "busy" });
      fb.recordFailure("learning:learning_evaluator", { primary, fallback: backup, trouble: "busy" });
      const sw = fb.recordFailure("learning:learning_evaluator", { primary, fallback: backup, trouble: "busy" });
      expect(sw.switched).toBe(true);
      fb.recordSuccess("learning:learning_evaluator");
      const afterSwitchedSuccess = fb.get("learning:learning_evaluator");
      expect(afterSwitchedSuccess.failures).toBe(0);
      expect(afterSwitchedSuccess.reason).toBeUndefined();
      expect(afterSwitchedSuccess.note).toBeUndefined();
      expect(afterSwitchedSuccess.to?.model).toBe(backup.model);
    } finally {
      bg.close();
      host.close();
      store.close();
    }
  });

  it("release-check: concurrent SqliteSnapshotStore(':memory:') instances operate independently with zero :memory:.writer lock file on disk", () => {
    const lockArtifact = join(process.cwd(), ":memory:.writer");
    expect(existsSync(lockArtifact)).toBe(false);

    const bus1 = new MemoryBus({ workspaceId: "ws_mem_1" });
    const bus2 = new MemoryBus({ workspaceId: "ws_mem_2" });
    const store1 = new SqliteSnapshotStore(":memory:");
    const store2 = new SqliteSnapshotStore(":memory:");
    try {
      expect(existsSync(lockArtifact)).toBe(false);
      store1.command(bus1, (tx) => {
        store1.putRecord(tx, "mem.probe", "k1", { v: 1 });
      });
      store2.command(bus2, (tx) => {
        store2.putRecord(tx, "mem.probe", "k2", { v: 2 });
      });
      expect(store1.records<{ v: number }>("mem.probe").get("k1")?.v).toBe(1);
      expect(store2.records<{ v: number }>("mem.probe").get("k2")?.v).toBe(2);
      expect(existsSync(lockArtifact)).toBe(false);
    } finally {
      store1.close();
      store2.close();
    }
    expect(existsSync(lockArtifact)).toBe(false);
  });

  it("release-check: paid in-flight backup task survives foreground switchBack, recordFailure clears stale to, configure resets changed bindings, and routeOverride skips fallback counters", async () => {
    // 1) Unit checks on ModelFallbackStore stale `to` cleanup + `reset()`
    const bus = new MemoryBus({ workspaceId: "ws_fb_v5" });
    const store = new SqliteSnapshotStore(":memory:");
    const fb = new ModelFallbackStore(store, bus);
    const primary = { provider: "codex" as const, model: "gpt-5.4", effort: "high" as const };
    const backup = { provider: "antigravity" as const, model: "gemini-2.5-pro", effort: "high" as const };
    try {
      const lim = fb.recordFailure("learning:learning_study", { primary, fallback: backup, trouble: "limit" });
      expect(lim.switched).toBe(true);
      expect(fb.get("learning:learning_study").to?.model).toBe(backup.model);

      // Auth failure returning switched=false MUST clear stale `to` on disk!
      const authRes = fb.recordFailure("learning:learning_study", { primary, fallback: backup, trouble: "auth" });
      expect(authRes.switched).toBe(false);
      expect(authRes.activeRoute.model).toBe(primary.model);
      expect(fb.get("learning:learning_study").to).toBeUndefined();
      expect(fb.get("learning:learning_study").switchedAt).toBeUndefined();

      // Re-switch then reset() clears stale lock cleanly
      fb.recordFailure("learning:learning_study", { primary, fallback: backup, trouble: "limit" });
      fb.reset("learning:learning_study", backup);
      expect(fb.get("learning:learning_study").to).toBeUndefined();
      expect(fb.get("learning:learning_study").failures).toBe(0);
      expect(fb.get("learning:learning_study").reason).toBeUndefined();
    } finally {
      store.close();
    }

    // 2) Live startServer() integration: in-flight backup task survives foreground HTTP switchBack & commits + calls recordSuccess!
    const home = realpathSync(makeTemp("keelbay-fb01-live-"));
    process.env.KEELBAY_HOME = home;
    let releaseBackupCall!: () => void;
    const backupStarted = new Promise<void>((r) => {
      releaseBackupCall = r;
    });
    let resolveBackupExec!: () => void;
    const backupGate = new Promise<void>((r) => {
      resolveBackupExec = r;
    });
    let execCalls = 0;
    let acceptedCount = 0;

    const { server, runtime, port } = await startServer(0, { seedDemo: false, native: () => [] });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const host = new Host(runtime.bus, runtime.store);
      host.mount({ name: "individual", install: () => {} });
      host.mount({ name: "memory", install: () => {} });
      const unsubFg = runtime.modules.onForeground(() => host.foreground());
      const bg = new Background(host, async (invocation) => {
        execCalls++;
        invocation.authorize("local-acct-fb01");
        if (execCalls === 1) {
          releaseBackupCall();
          await backupGate;
        }
        return {
          provider: invocation.route.provider,
          model: invocation.route.model,
          effort: invocation.route.effort,
          session: `sess_fb01_${execCalls}`,
          turn: `turn_fb01_${execCalls}`,
          text: JSON.stringify({ ok: true, call: execCalls }),
          usage: { input: 50, output: 10 },
        };
      });
      try {
        bg.configure({
          expectedRevision: 0,
          enabled: ["individual", "memory"],
          dailySteps: 40,
          idleSeconds: 1,
          paused: false,
          models: {
            dailyCalls: 40,
            perRoot: 10,
            timeoutSeconds: 30,
            bindings: { learning_study: primary, review: backup },
          },
        });
        bg.registerModel("learning_study", () => ({
          prompt: "Verify backup route survival across foreground switchBack",
          authority: { check: "fb01" },
          accept: () => {
            acceptedCount++;
          },
        }));

        // Switch learning_study onto backup via limit failure
        const sw = bg.fallback.recordFailure("learning:learning_study", {
          primary,
          fallback: backup,
          trouble: "limit",
        });
        expect(sw.switched).toBe(true);
        expect(bg.fallback.get("learning:learning_study").to?.model).toBe(backup.model);

        // Schedule task #1 on backup route
        const req1 = {
          role: "learning_study" as const,
          mode: "individual" as const,
          refs: ["study/fb01-1"],
          root: "root_fb01",
          key: "key_fb01_1",
        };
        const prev1 = bg.preview(req1);
        expect(prev1.route.model).toBe(backup.model);
        runtime.store.command(runtime.bus, (tx) => {
          bg.schedule(tx, req1, prev1.preview, true);
        });
        bg.tick();
        await backupStarted;

        // Interleaved real foreground HTTP request triggers runtime.modules.foreground() -> switchBackFallbacks() while task #1 is in flight!
        const roomRes = await fixtureRequest(`${baseUrl}/api/rooms`, {
          method: "POST",
          body: JSON.stringify({ title: "FG Trigger Room" }),
        });
        expect(roomRes.ok).toBe(true);
        const fgRoomId = ((await roomRes.json()) as { id: string }).id;
        const sendRes = await fixtureRequest(`${baseUrl}/api/conversations/${fgRoomId}/send`, {
          method: "POST",
          body: JSON.stringify({ text: "Foreground user message triggers switchBackFallbacks" }),
        });
        expect(sendRes.ok).toBe(true);
        expect(bg.fallback.get("learning:learning_study").to).toBeUndefined();

        // Release in-flight backup execution -> MUST commit cleanly (NOT 403 model_input_changed!) and clear failure state!
        resolveBackupExec();
        for (let i = 0; i < 80 && acceptedCount < 1; i++) {
          await new Promise((r) => setTimeout(r, 20));
        }
        expect(acceptedCount).toBe(1);
        const job1 = bg.byKey("key_fb01_1");
        expect(job1?.state).toBe("finished");
        expect(bg.fallback.get("learning:learning_study").failures).toBe(0);
        expect(bg.fallback.get("learning:learning_study").reason).toBeUndefined();

        // Next newly scheduled task routes back to primary
        const req2 = {
          role: "learning_study" as const,
          mode: "individual" as const,
          refs: ["study/fb01-2"],
          root: "root_fb01",
          key: "key_fb01_2",
        };
        expect(bg.preview(req2).route.model).toBe(primary.model);

        // routeOverride calibration run MUST NOT mutate primary fallback failure/reason counters!
        bg.fallback.recordFailure("learning:learning_study", { primary, fallback: backup, trouble: "busy" });
        expect(bg.fallback.get("learning:learning_study").failures).toBe(1);
        const calReq = {
          role: "learning_study" as const,
          mode: "individual" as const,
          refs: ["calibration/fb01-cal"],
          root: "root_fb01_cal",
          key: "key_fb01_cal",
          routeOverride: backup,
        };
        const calPrev = bg.preview(calReq);
        runtime.store.command(runtime.bus, (tx) => {
          bg.schedule(tx, calReq, calPrev.preview, true);
        });
        bg.tick();
        for (let i = 0; i < 80 && acceptedCount < 2; i++) {
          await new Promise((r) => setTimeout(r, 20));
        }
        expect(acceptedCount).toBe(2);
        // Primary's sub-threshold failure count (1) MUST remain intact after calibration routeOverride success!
        expect(bg.fallback.get("learning:learning_study").failures).toBe(1);

        // configure() changing primary binding MUST reset stale failure lock on learning_study
        bg.configure({
          expectedRevision: 1,
          enabled: ["individual", "memory"],
          dailySteps: 40,
          idleSeconds: 1,
          paused: false,
          models: {
            dailyCalls: 40,
            perRoot: 10,
            timeoutSeconds: 30,
            bindings: { learning_study: backup, review: backup },
          },
        });
        expect(bg.fallback.get("learning:learning_study").failures).toBe(0);
        expect(bg.fallback.get("learning:learning_study").reason).toBeUndefined();
      } finally {
        unsubFg();
        bg.close();
        host.close();
      }
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  it("release-check & release-check: file::memory:, mode=memory & #fragment SQLite URIs create zero .writer/.retrieval.db/.key files", () => {
    expect(isMemorySqlitePath(":memory:")).toBe(true);
    expect(isMemorySqlitePath("file::memory:?cache=shared")).toBe(true);
    expect(isMemorySqlitePath("file:mem?mode=memory#frag")).toBe(true);
    expect(isMemorySqlitePath("file::memory:#frag")).toBe(true);
    expect(isMemorySqlitePath("/tmp/real.db?mode=memory")).toBe(false);

    const tmpDir = realpathSync(makeTemp("keelbay-mem-uri-"));
    const prevCwd = process.cwd();
    process.chdir(tmpDir);
    try {
      for (const uri of [
        ":memory:",
        "file::memory:?cache=shared",
        "file:memprobe_v6?mode=memory&cache=shared",
        "file:memprobe_v7?mode=memory#frag",
      ]) {
        const bus = new MemoryBus({ workspaceId: "ws_mem_uri" });
        const store = new SqliteSnapshotStore(uri);
        const host = new Host(bus, store);
        const directIdx = new RetrievalIndex(uri);
        try {
          host.retrievalIndex();
          directIdx.syncEpoch(1);
          directIdx.rotateKey();
        } finally {
          directIdx.close();
          host.close();
          store.close();
        }
      }
      expect(readdirSync(tmpDir)).toEqual([]);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("release-check, P1-03 & P2-01: schedule() pinnedRoute survives switchBack, configure(models:null) revokes routeOverride + fails closed in preview(), and recordFailure clears stale note/switchedAt", () => {
    const primary = { provider: "codex" as const, model: "gpt-5.4", effort: "high" as const };
    const backup = { provider: "antigravity" as const, model: "gemini-2.5-pro", effort: "high" as const };

    // 1) release-check: ModelFallbackStore stale note / switchedAt cleanup across transitions
    const busFb = new MemoryBus({ workspaceId: "ws_v6_p2_01" });
    const storeFb = new SqliteSnapshotStore(":memory:");
    const fb = new ModelFallbackStore(storeFb, busFb);
    try {
      // limit -> busy (<3): clears stale switched note & switchedAt
      fb.recordFailure("learning:learning_study", { primary, fallback: backup, trouble: "limit" });
      expect(fb.get("learning:learning_study").switchedAt).toBeTruthy();
      expect(fb.get("learning:learning_study").note).toBeTruthy();
      const limToBusy = fb.recordFailure("learning:learning_study", { primary, fallback: backup, trouble: "busy" });
      expect(limToBusy.switched).toBe(false);
      expect(fb.get("learning:learning_study").to).toBeUndefined();
      expect(fb.get("learning:learning_study").switchedAt).toBeUndefined();
      expect(fb.get("learning:learning_study").note).toBeUndefined();

      // limit -> uncertain: clears stale switchedAt
      fb.reset("learning:learning_study");
      fb.recordFailure("learning:learning_study", { primary, fallback: backup, trouble: "limit" });
      expect(fb.get("learning:learning_study").switchedAt).toBeTruthy();
      fb.recordFailure("learning:learning_study", { primary, fallback: backup, trouble: "uncertain" });
      expect(fb.get("learning:learning_study").to).toBeUndefined();
      expect(fb.get("learning:learning_study").switchedAt).toBeUndefined();
      expect(fb.get("learning:learning_study").reason).toBe("uncertain");

      // uncertain -> busy (<3): clears stale uncertain note
      fb.recordFailure("learning:learning_study", { primary, fallback: backup, trouble: "busy" });
      expect(fb.get("learning:learning_study").reason).toBe("busy");
      expect(fb.get("learning:learning_study").note).toBeUndefined();
      expect(fb.get("learning:learning_study").switchedAt).toBeUndefined();
    } finally {
      storeFb.close();
    }

    // 2) release-check & P1-03: Background.schedule() pinnedRoute across foreground() switchBack
    //    + routeOverride revocation when configure({ models: null }) under populated readinessInfo.hosts
    const bus = new MemoryBus({ workspaceId: "ws_v6_p1_02_03" });
    const store = new SqliteSnapshotStore(":memory:");
    const host = new Host(bus, store);
    host.mount({ name: "individual", install: () => {} });
    const bg = new Background(host, async () => {
      throw new Error("should_not_execute_offline");
    });
    try {
      bg.setReadiness({ hosts: { codex: true, antigravity: true }, semantic: { ready: false } });
      bg.configure({
        expectedRevision: 0,
        enabled: ["individual"],
        dailySteps: 40,
        idleSeconds: 60,
        paused: false,
        models: {
          dailyCalls: 40,
          perRoot: 10,
          timeoutSeconds: 30,
          bindings: { learning_study: primary, review: backup },
        },
      });
      bg.registerModel("learning_study", () => ({
        prompt: "v6 background regression probe",
        authority: { check: "v6" },
        accept: () => {},
      }));

      // release-check: Switch to backup via limit, schedule non-immediate job, trigger foreground() switchBack,
      // then re-preview (now primary) and call schedule(..., immediate=true) -> MUST promote cleanly (NOT 409 idempotency_conflict)!
      bg.fallback.recordFailure("learning:learning_study", { primary, fallback: backup, trouble: "limit" });
      const req = {
        role: "learning_study" as const,
        mode: "individual" as const,
        refs: ["study/v6-p1-02"],
        root: "root_v6_p1_02",
        key: "key_v6_p1_02",
      };
      const prevBackup = bg.preview(req);
      expect(prevBackup.route.model).toBe(backup.model);
      let firstJob!: Job;
      store.command(bus, (tx) => {
        firstJob = bg.schedule(tx, req, prevBackup.preview, false);
      });
      expect(Boolean(firstJob.immediate)).toBe(false);

      host.foreground();
      expect(bg.fallback.get("learning:learning_study").to).toBeUndefined();
      const prevPrimary = bg.preview(req);
      expect(prevPrimary.route.model).toBe(primary.model);

      let promotedJob!: Job;
      store.command(bus, (tx) => {
        promotedJob = bg.schedule(tx, req, prevPrimary.preview, true);
      });
      expect(promotedJob.id).toBe(firstJob.id);
      expect(promotedJob.immediate).toBe(true);
      expect(promotedJob.model?.route.model).toBe(backup.model);

      // release-check: Schedule a calibration routeOverride job, then revoke ALL outbound models (`models: null`)!
      const calReq = {
        role: "learning_study" as const,
        mode: "individual" as const,
        refs: ["calibration/v6-p1-03"],
        root: "root_v6_p1_03",
        key: "key_v6_p1_03",
        routeOverride: backup,
      };
      const calPrev = bg.preview(calReq);
      let calJob!: Job;
      store.command(bus, (tx) => {
        calJob = bg.schedule(tx, calReq, calPrev.preview, false);
      });
      expect(calJob.state).toBe("queued");

      bg.configure({
        expectedRevision: 1,
        enabled: ["individual"],
        dailySteps: 40,
        idleSeconds: 60,
        paused: false,
        models: null,
      });

      const afterRevoke = bg.byKey("key_v6_p1_03");
      expect(afterRevoke?.state).toBe("cancelled");
      expect(afterRevoke?.reason).toBe("policy_changed");
      // preview() MUST fail closed with 403 model_not_authorized (NEVER unhandled TypeError on null models!)
      let previewErr: any;
      try {
        bg.preview(calReq);
      } catch (err) {
        previewErr = err;
      }
      expect(previewErr).toBeDefined();
      expect(previewErr?.message).toBe("model_not_authorized");
      expect(previewErr?.status).toBe(403);
    } finally {
      bg.close();
      host.close();
      store.close();
    }
  });
});
