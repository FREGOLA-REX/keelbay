import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryBus } from "@keelbay/core";
import { SqliteSnapshotStore } from "@keelbay/core/node";
import { credentialPath } from "@keelbay/mcp/local";
import {
  FileInboxAdapter,
  NativeTurnAdapter,
  antigravityCli,
  antigravityDialect,
  claudeCli,
  claudeDialect,
  codexCli,
  codexDialect,
} from "@keelbay/adapters";
import { fixtureRequest } from "../../../scripts/fixture-http.js";
import { createRuntime } from "./runtime.js";
import { startServer } from "./server.js";
import { classifyAdmissionRisk, type CaptureWatermark } from "./modules/learning/memory-capture.js";
import { MAX_AUDIT_MARKDOWN_LINES, renderAuditProjectionMarkdown } from "./modules/audit-projection.js";
import { sanitizeTraceSummary } from "./modules/trace-graph.js";
import { fingerprint } from "./modules/catalog.js";
import { defaultModelBindings } from "./modules/learning/model-roles.js";
import type { Registry } from "./modules/learning/registry.js";
import type { MemoryMaintainer } from "./modules/learning/memory-maintainer.js";
import type { WorkService } from "./modules/work.js";
import type { Context } from "./modules/context.js";

const tempDirs: string[] = [];
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Keelbay C1 Test",
      GIT_AUTHOR_EMAIL: "c1@keelbay.local",
      GIT_COMMITTER_NAME: "Keelbay C1 Test",
      GIT_COMMITTER_EMAIL: "c1@keelbay.local",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

function makeGitRepo(prefix = "keelbay-c1-repo-"): { repoRoot: string; isolationRoot: string } {
  const root = makeTemp(prefix);
  const repo = join(root, "repo");
  const iso = join(root, "worktrees");
  mkdirSync(repo, { recursive: true });
  mkdirSync(iso, { recursive: true });
  git(repo, ["init", "-b", "main"]);
  writeFileSync(join(repo, "README.md"), "# C1 Test Repo\n", "utf8");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init"]);
  return { repoRoot: realpathSync(repo), isolationRoot: realpathSync(iso) };
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Privacy & Recovery: contract-check, 6-Gate Room Privacy, Project Trust, Trace Graph, Managed Worktrees & Recovery", () => {
  it("contract-check: cold-hot deliveries/receipts/contextSnapshots bound RAM while serving cold lookups, cold agent_ack, and tx rollback cleanly", async () => {
    const home = makeTemp("keelbay-c1-w5-mem-");
    const db = join(home, "keelbay.db");

    // Seed >700 submitted deliveries across 1 room on a detached MemoryBus, then persist to SQLite.
    const seedBus = new MemoryBus();
    seedBus.registerSession({
      session: {
        id: "s1",
        provider: "codex",
        harness: "cli",
        host: "terminal",
        nativeIdentity: "n1",
        displayName: "Codex 1",
        alias: "codex1",
        communicationEnabled: true,
      },
      participantId: "p1",
    });
    seedBus.createRoom({ id: "r1", title: "Scale Room", createdBy: "user", wakeMode: "swarm" });
    await seedBus.joinRoom({ conversationId: "r1", participantId: "p1" });
    await seedBus.updateRoomPolicy({
      conversationId: "r1",
      agentMessagesPerMinute: 1000,
      maxAutoRounds: 100,
      maxConcurrent: 10,
    });

    const sentResults: { msgId: string; deliveryId: string }[] = [];
    for (let i = 0; i < 650; i += 1) {
      const res = await seedBus.send({
        conversationId: "r1",
        senderId: "user",
        target: { kind: "room", id: "r1" },
        text: `historical message #${i}`,
        mentionParticipantIds: ["p1"],
        idempotencyKey: `w5_k_${i}`,
        source: "user",
      });
      sentResults.push({ msgId: res.message.id, deliveryId: res.deliveries[0]!.id });
    }
    const seedStore = new SqliteSnapshotStore(db);
    seedStore.save(seedBus);
    seedStore.close();

    // Cold-start load into a writer-backed MemoryBus (identical to daemon runtime).
    const store = new SqliteSnapshotStore(db);
    try {
      const bus = store.load(new MemoryBus({ writer: store }));
      // Hot RAM window stays strictly capped at 500 terminal deliveries & ~500 receipts!
      expect(bus.deliveries.length).toBeLessThanOrEqual(500);
      expect(bus.receipts.length).toBeLessThanOrEqual(500);
      // Authoritative total counts remain 100% exact!
      expect(bus.deliveryCount).toBe(650);
      expect(bus.submittedCount("r1")).toBe(650);
      expect(bus.contextSnapshots.size).toBe(650);
      expect(bus.activeDeliveries()).toHaveLength(0);

      // Cold historical delivery #0 (evicted from hot RAM!) must resolve transparently via SQLite index!
      const oldest = sentResults[0]!;
      expect(bus.deliveries.some((d) => d.id === oldest.deliveryId)).toBe(false);
      const coldDelivery = bus.getDelivery(oldest.deliveryId);
      expect(coldDelivery?.state).toBe("submitted");
      expect(bus.deliveriesForMessage(oldest.msgId).map((d) => d.id)).toEqual([oldest.deliveryId]);
      expect(bus.receiptsForDelivery(oldest.deliveryId).length).toBeGreaterThanOrEqual(1);
      expect(bus.contextSnapshots.get(oldest.deliveryId)?.query).toContain("historical message #0");

      // Acknowledge a COLD historical delivery and verify durable persistence across restart!
      // P2-PG-C1-07: late cold receipt is trimmed from hot `bus.receipts` right after commit while readable via SQLite!
      const ack = store.command(bus, () =>
        bus.acknowledgeDelivery({ deliveryId: oldest.deliveryId, sessionId: "s1", via: "mcp" }),
      );
      expect(ack.proofLevel).toBe("agent_ack");
      expect(bus.receipts.some((r) => r.deliveryId === oldest.deliveryId)).toBe(false);
      expect((await bus.getReceipts(oldest.deliveryId)).some((r) => r.proofLevel === "agent_ack")).toBe(true);

      // P2-PG-C1-07: 0-delivery chat message MUST NOT grow `hotCompleteMessages`!
      const zeroDelivMsg = await bus.send({
        conversationId: "r1",
        senderId: "user",
        target: { kind: "room", id: "r1" },
        text: "Note with zero deliveries",
        idempotencyKey: "w5_zero_deliv_1",
        source: "user",
      });
      expect(zeroDelivMsg.deliveries).toHaveLength(0);
      expect((bus as any).hotCompleteMessages.has(zeroDelivMsg.message.id)).toBe(false);

      // Verify transaction rollback preserves submittedCount, hotCompleteMessages & cold caches cleanly!
      const submittedBefore = bus.submittedCount("r1");
      const hotMsgsBefore = (bus as any).hotCompleteMessages.size;
      expect(() =>
        store.command(bus, () => {
          bus.enqueueDispatch(store.tx.active!, {
            conversationId: "r1",
            senderId: "user",
            target: { kind: "participant", id: "p1" },
            text: "rolled back dispatch",
            idempotencyKey: "module_work_rollback_test_1",
            dispatch: { module: "work", ref: "rb_1" },
          });
          throw new Error("forced_tx_rollback");
        }),
      ).toThrow("forced_tx_rollback");
      expect(bus.submittedCount("r1")).toBe(submittedBefore);
      expect((bus as any).hotCompleteMessages.size).toBe(hotMsgsBefore);
      expect(bus.activeDeliveries()).toHaveLength(0);
    } finally {
      store.close();
    }

    // Reopen to prove cold `agent_ack` survived restart!
    const store2 = new SqliteSnapshotStore(db);
    try {
      const bus2 = store2.load(new MemoryBus({ writer: store2 }));
      const receiptsAfter = await bus2.getReceipts(sentResults[0]!.deliveryId);
      expect(receiptsAfter.some((r) => r.proofLevel === "agent_ack")).toBe(true);
    } finally {
      store2.close();
    }
  });

  it("Room privacy boundary (all 6 gates + atomic downgrade fence + single-seat revocation): personal_team vs shared_boundary privacy isolation", async () => {
    const home = makeTemp("keelbay-c1-privacy-");
    const rt = createRuntime({ home, hydrate: true, native: () => [] });
    const reg = () => rt.modules.service<Registry>("learning")!;
    const mem = () => rt.modules.service<MemoryMaintainer>("memory")!;
    const ctx = () => rt.modules.service<Context>("context")!;
    const call = async (actor: string, tool: string, args: unknown): Promise<any> => rt.modules.call(actor, tool, args);

    try {
      // Register 3 owner sessions + 1 external paired reader + 1 outside session.
      for (const [id, alias, provider] of [
        ["s_lead", "lead", "codex"],
        ["s_builder", "builder", "claude"],
        ["s_planner", "planner", "codex"],
        ["s_outside", "outside", "codex"],
        ["s_reader", "ext_reader", "reader"],
      ] as const) {
        rt.bus.registerSession({
          session: {
            id,
            provider,
            harness: "cli",
            host: "terminal",
            nativeIdentity: `nat_${id}`,
            displayName: alias,
            alias,
            communicationEnabled: true,
          },
          participantId: `p_${id}`,
        });
      }

      // Default room MUST fail-closed to `shared_boundary`!
      rt.bus.createRoom({ id: "room_shared", title: "Default Shared Room", createdBy: "user", wakeMode: "swarm" });
      await rt.bus.joinRoom({ conversationId: "room_shared", participantId: "p_s_lead" });
      await rt.bus.joinRoom({ conversationId: "room_shared", participantId: "p_s_builder" });
      expect(rt.modules.roomTrustTopology("room_shared")).toBe("shared_boundary");

      // Explicit `personal_team` room for owner's own multi-agent sessions.
      rt.bus.createRoom({
        id: "room_personal",
        title: "Owner Personal Team",
        createdBy: "user",
        wakeMode: "swarm",
        trustTopology: "personal_team",
      });
      await rt.bus.joinRoom({ conversationId: "room_personal", participantId: "p_s_lead" });
      await rt.bus.joinRoom({ conversationId: "room_personal", participantId: "p_s_builder" });
      await rt.bus.joinRoom({ conversationId: "room_personal", participantId: "p_s_planner" });
      expect(rt.modules.roomTrustTopology("room_personal")).toBe("personal_team");

      // Enable memory capture policy for watermark tests.
      await call("user", "keelbay_learning_configure", {
        expectedRevision: reg().runtime.policy.revision,
        enabled: ["memory", "individual", "team"],
        autoCapture: true,
        backfill: "on",
        maintenance: "on",
        dailySteps: 200,
        idleSeconds: 1,
        paused: false,
        models: {
          bindings: defaultModelBindings({ codex: false, antigravity: true })!,
          dailyCalls: 100,
          perRoot: 20,
          timeoutSeconds: 60,
        },
      });

      // Seed owner messages in both rooms to mint learning grants.
      const mShared = await rt.bus.send({
        conversationId: "room_shared",
        senderId: "user",
        target: { kind: "room", id: "room_shared" },
        text: "Always keep currency in integer cents.",
        idempotencyKey: "uc_shared_1",
        source: "user",
      });
      const mPersonal = await rt.bus.send({
        conversationId: "room_personal",
        senderId: "user",
        target: { kind: "room", id: "room_personal" },
        text: "Always prefer concise bullet points with zero filler.",
        idempotencyKey: "uc_personal_1",
        source: "user",
      });
      const mAgent = await rt.bus.send({
        conversationId: "room_personal",
        senderId: "p_s_lead",
        target: { kind: "room", id: "room_personal" },
        text: "Agent note: I suggest verbose paragraphs.",
        idempotencyKey: "uc_agent_1",
        source: "agent",
      });

      const mintGrant = (roomId: string, msg: typeof mShared.message, recipient: string) => {
        let gid = "";
        rt.store.command(rt.bus, (tx) => {
          gid = ctx().issueAutoLearningGrant(tx, {
            source: roomId,
            key: `${msg.id}@${msg.revision}`,
            recipient,
          })!;
        });
        expect(gid).toBeTruthy();
        return gid;
      };

      const gShared = mintGrant("room_shared", mShared.message, "s_lead");
      const gPersonalLead = mintGrant("room_personal", mPersonal.message, "s_lead");
      const gAgent = mintGrant("room_personal", mAgent.message, "s_lead");

      // GATE 3 (`memory-maintainer.ts`):
      // - shared_boundary multi-member room rejects room-scoped UserCard (`422 usercard_private_only`)
      await expect(
        call("user", "keelbay_memory_propose", {
          grants: [gShared],
          kind: "usercard",
          topic: "cents-pref",
          content: "Always keep currency in integer cents.",
          scope: { kind: "room", id: "room_shared" },
        }),
      ).rejects.toThrow("usercard_private_only");

      // - agent-authored source rejects UserCard (`403 user_source_required`)
      await expect(
        call("user", "keelbay_memory_propose", {
          grants: [gAgent],
          kind: "usercard",
          topic: "agent-pref",
          content: "Agent note: I suggest verbose paragraphs.",
          scope: { kind: "room", id: "room_personal" },
        }),
      ).rejects.toThrow("user_source_required");

      // - personal_team room ALLOWS owner-authored UserCard proposal AND requires `usercard_change` confirmation!
      const ucRisk = classifyAdmissionRisk(reg(), {
        kind: "usercard",
        topic: "bullet-style",
        content: "Always prefer concise bullet points with zero filler.",
        scope: { kind: "room", id: "room_personal" },
        actor: "s_lead",
        sourceConversation: "room_personal",
        revival: "distinct",
      });
      expect(ucRisk).toBe("usercard_change");

      // Low-risk additive fact in `personal_team` allows auto-admission (`null`), while `shared_boundary` mandates `shared_room_scope`!
      expect(
        classifyAdmissionRisk(reg(), {
          kind: "fact",
          topic: "repo-layout",
          content: "Tests run under vitest.",
          scope: { kind: "room", id: "room_personal" },
          actor: "s_lead",
          sourceConversation: "room_personal",
          revival: "distinct",
        }),
      ).toBeNull();
      expect(
        classifyAdmissionRisk(reg(), {
          kind: "fact",
          topic: "repo-layout",
          content: "Tests run under vitest.",
          scope: { kind: "room", id: "room_shared" },
          actor: "s_lead",
          sourceConversation: "room_shared",
          revival: "distinct",
        }),
      ).toBe("shared_room_scope");

      const proposedUc = await call("user", "keelbay_memory_propose", {
        grants: [gPersonalLead],
        kind: "usercard",
        topic: "bullet-style",
        content: "Always prefer concise bullet points with zero filler.",
        scope: { kind: "room", id: "room_personal" },
      });
      await call("user", "keelbay_asset_decide", {
        assetId: proposedUc.assetId,
        version: proposedUc.id,
        hash: proposedUc.hash,
        expectedRevision: proposedUc.revision,
        action: "adopt",
        reason: "Confirm owner UserCard",
      });
      const ucVersion = reg().version(proposedUc.id)!;

      // GATE 1 (`asset-recall.ts`):
      // - Allowed in `personal_team` for owner member with zero external recipients!
      expect(
        reg().recall.userCardAllowed(ucVersion, {
          actor: "s_lead",
          roomId: "room_personal",
          query: "",
          recipients: new Set(["user", "s_lead", "s_builder"]),
        }),
      ).toBe(true);
      // - STRICTLY BLOCKED in `scope.planning`!
      expect(
        reg().recall.userCardAllowed(ucVersion, {
          actor: "s_lead",
          roomId: "room_personal",
          query: "",
          planning: { roles: new Set(["builder"]), tools: new Set(["keelbay_read"]) },
        }),
      ).toBe(false);
      // - STRICTLY BLOCKED in shared project scope (`scope.projectId`)!
      expect(
        reg().recall.userCardAllowed(ucVersion, {
          actor: "s_lead",
          roomId: "room_personal",
          projectId: "proj_1",
          query: "",
        }),
      ).toBe(false);
      // - STRICTLY BLOCKED when external/non-room entity appears in `scope.recipients`!
      expect(
        reg().recall.userCardAllowed(ucVersion, {
          actor: "s_lead",
          roomId: "room_personal",
          query: "",
          recipients: new Set(["s_lead", "s_outside"]),
        }),
      ).toBe(false);
      expect(
        reg().recall.userCardAllowed(ucVersion, {
          actor: "s_lead",
          roomId: "room_personal",
          query: "",
          recipients: new Set(["s_lead", "s_reader"]),
        }),
      ).toBe(false);

      // GATE 4 (`research.ts` — CRITICAL Room-Skill Privacy Seal!):
      // EVEN inside `personal_team`, room-level / project-level Skill / Playbook / TeamPolicy derivation MUST return `[]`!
      const roomResearchCards = (reg().curator.research as any).activeUserCards("s_lead", {
        kind: "room",
        id: "room_personal",
      });
      expect(roomResearchCards).toEqual([]);
      expect((reg().curator.research as any).activeUserCards("s_lead", { kind: "project", id: "proj_1" })).toEqual([]);
      expect((reg().curator.research as any).activeUserCards("s_lead", { kind: "workspace" })).toEqual([]);

      // GATE 5 (`replay.ts`):
      // Verify protection replay reads UserCard ONLY for `mode === "individual"` in `personal_team`, NEVER `mode === "team"` or `shared_boundary`!
      const checkReplayUserCards = (mode: "individual" | "team", roomIdForScope: string, grantId: string) => {
        const studyKey = `study_${mode}_${roomIdForScope}_${Date.now()}`;
        const teamSpec =
          mode === "team"
            ? {
                members: ["s_builder", "s_planner"],
                access: { s_lead: [0], s_builder: [0], s_planner: [0] },
                facts: { fileAccess: "single", dependency: "independent", reviewRequirement: "self" },
              }
            : undefined;
        const setObj = reg().curator.replay.sets.freezeAuto({
          actor: "s_lead",
          room: roomIdForScope,
          cases: [
            {
              sourceId: `src_${mode}_${roomIdForScope}`,
              partition: "source",
              sample: {
                family: `f_s_${mode}_${roomIdForScope}`,
                task: `Source task ${mode} ${roomIdForScope}`,
                ...(teamSpec ? { team: teamSpec, files: [{ ref: "f0", text: "Record 0" }] } : {}),
              },
            },
            {
              sourceId: `prot_${mode}_${roomIdForScope}`,
              partition: "protection",
              sample: {
                family: `f_p_${mode}_${roomIdForScope}`,
                task: `Protection task ${mode} ${roomIdForScope}`,
                ...(teamSpec ? { team: teamSpec, files: [{ ref: "f0", text: "Record 0" }] } : {}),
              },
            },
          ],
        });
        let candId = "";
        rt.store.command(rt.bus, (tx) => {
          reg().curator.replay.sets.bind(tx, setObj.id, studyKey);
          const content =
            mode === "team"
              ? JSON.stringify({
                  members: ["s_builder", "s_planner"],
                  contracts: [
                    {
                      when: { fileAccess: "single", dependency: "independent", reviewRequirement: "self" },
                      mode: "solo",
                      primary: "s_builder",
                      review: "self",
                      duties: [{ member: "s_builder", responsibility: "Deliver answer", tools: ["keelbay_read"] }],
                      handoff: "Direct summary",
                      disagreement: "Escalate to owner",
                      refuse: "Stop on ambiguity",
                    },
                  ],
                })
              : JSON.stringify({
                  kind: "skill",
                  instructions: "Keep results concise.",
                  applies: "Test tasks",
                  excludes: "None",
                  rules: [{ id: "r1", principle: "Be accurate", except: "None", verify: "Check", stop: "Done" }],
                  references: [{ title: "ref", body: "Accuracy" }],
                });
          const v = reg().propose(
            tx,
            mode,
            { scope: { kind: "room", id: roomIdForScope }, topic: `skill-${mode}`, grants: [grantId] } as any,
            mode === "team" ? "playbook" : "skill",
            content,
            { study: studyKey },
          );
          candId = v.id;
        });
        const spyRev = vi.spyOn(reg().curator.research, "reviewed").mockImplementation((v) => v.id === candId);
        const spySup = vi.spyOn(reg(), "supported").mockImplementation((v) => v.id === candId || v.kind === "usercard");
        const spyAdm = vi.spyOn(reg().admission, "assertRequestAllowed").mockImplementation(() => {});
        try {
          const cand = reg().version(candId)!;
          const boundSet = reg().curator.replay.sets.get(setObj.id);
          const route = defaultModelBindings({ codex: false, antigravity: true })!.replay_execution!;
          const ticketHash = (reg().curator.replay as any).digest(cand, boundSet, [], undefined, route, 1, undefined, undefined);
          const ticket = {
            id: cand.id,
            version: cand.id,
            hash: ticketHash,
            set: boundSet.id,
            protections: [],
            route,
            repeats: 1 as const,
            at: new Date().toISOString(),
          };
          rt.store.command(rt.bus, (tx) => {
            rt.store.putRecord(tx, "curator.tickets", ticket.id, ticket);
            (reg().curator.replay as any).tickets.set(ticket.id, ticket);
          });
          const rctx = (reg().curator.replay as any).context(ticket.id);
          const protIdx = boundSet.cases.findIndex((c) => c.partition === "protection");
          const judgeStep = rctx.plan.findIndex((l: any) => l.index === protIdx && l.choice === "forward");
          const baseLane = rctx.plan.find((l: any) => l.index === protIdx && l.choice === "base" && (l.terminal || mode === "individual"))!;
          const candLane = rctx.plan.find((l: any) => l.index === protIdx && l.choice === "candidate" && (l.terminal || mode === "individual"))!;
          rt.store.command(rt.bus, (tx) => {
            for (const [lane, txt] of [
              [baseLane, "answer-base"],
              [candLane, "answer-cand"],
            ] as const) {
              const outKey = fingerprint(["replay/v1", ticket.id, lane]);
              const reading = { ticketId: ticket.id, answer: { result: txt, basis: "verified" } };
              rt.store.putRecord(tx, "curator.replay", outKey, reading);
              (reg().curator.replay as any).rows.set(outKey, reading);
            }
          });
          const req = reg().curator.replay.stepRequest(ticket.id, judgeStep);
          return (reg().curator.replay as any).prepare(req).prompt as string;
        } finally {
          spyRev.mockRestore();
          spySup.mockRestore();
          spyAdm.mockRestore();
        }
      };

      const indPersonalPrompt = checkReplayUserCards("individual", "room_personal", gPersonalLead);
      expect(indPersonalPrompt).toContain("Always prefer concise bullet points with zero filler.");
      const teamPersonalPrompt = checkReplayUserCards("team", "room_personal", gPersonalLead);
      expect(teamPersonalPrompt).not.toContain("Always prefer concise bullet points with zero filler.");
      const indSharedPrompt = checkReplayUserCards("individual", "room_shared", gShared);
      expect(indSharedPrompt).not.toContain("Always prefer concise bullet points with zero filler.");

      // GATE 2 (`memory-capture.ts` + Stable `CaptureWatermark` + Single-Seat Revocation Non-Disruption):
      await rt.bus.send({
        conversationId: "room_personal",
        senderId: "user",
        target: { kind: "room", id: "room_personal" },
        text: "Capture note: always validate schema versions before saving.",
        idempotencyKey: "wm_room_1",
        source: "user",
      });
      // Seed a seat-private native watermark for `s_lead` too!
      rt.store.command(rt.bus, (tx) => {
        rt.store.putRecord(tx, "memory.watermarks", "native:s_lead@1:", {
          id: "native:s_lead@1:",
          sourceKind: "native",
          source: "s_lead",
          recipient: "s_lead",
          bindingEpoch: 1,
          lastSeq: 1,
          seenKeys: [],
          pendingKeys: ["priv_lead_key_1"],
          updatedAt: Date.now(),
        } satisfies CaptureWatermark);
      });
      mem().autoCapture.persistPending();
      const wmsBefore = rt.store.records<CaptureWatermark>("memory.watermarks");
      const roomWmBefore = wmsBefore.get("conv:room:room_personal:");
      expect(roomWmBefore).toBeDefined();
      expect(roomWmBefore?.roomAnchorId).toBe("room:room_personal");
      expect(roomWmBefore?.trustTopology).toBe("personal_team");
      expect(roomWmBefore?.seatCursors).toMatchObject({ s_lead: expect.any(Number), s_builder: expect.any(Number) });
      const pendingBeforeRevoke = [...roomWmBefore!.pendingKeys];
      expect(pendingBeforeRevoke.length).toBeGreaterThanOrEqual(1);

      // Archive ONE seat (`s_lead`) -> erases ONLY `s_lead`'s private native watermark and re-anchors room watermark to `s_builder`!
      rt.bus.updateSession({ sessionId: "s_lead", archived: true });
      const wmsAfterSeatArchive = rt.store.records<CaptureWatermark>("memory.watermarks");
      expect(wmsAfterSeatArchive.has("native:s_lead@1:")).toBe(false);
      const roomWmAfterArchive = wmsAfterSeatArchive.get("conv:room:room_personal:")!;
      expect(roomWmAfterArchive).toBeDefined();
      expect(roomWmAfterArchive.recipient).toBe("s_builder");
      expect(roomWmAfterArchive.pendingKeys).toEqual(pendingBeforeRevoke);
      expect(roomWmAfterArchive.seatCursors?.s_lead).toBeUndefined();
      expect((roomWmAfterArchive.memberEligibilityEpoch ?? 0)).toBeGreaterThan(roomWmBefore!.memberEligibilityEpoch ?? 0);

      // Remaining seat (`s_builder`) continues capturing room messages without disruption!
      const mAfterArchive = await rt.bus.send({
        conversationId: "room_personal",
        senderId: "user",
        target: { kind: "room", id: "room_personal" },
        text: "Follow-up private preference before external reader joins.",
        idempotencyKey: "wm_room_2",
        source: "user",
      });
      mem().autoCapture.persistPending();
      const roomWmBeforeDowngrade = rt.store.records<CaptureWatermark>("memory.watermarks").get("conv:room:room_personal:")!;
      expect(roomWmBeforeDowngrade.pendingKeys.length).toBeGreaterThan(pendingBeforeRevoke.length);

      // Populate per-Host supply projection cache prior to downgrade so we prove Gate 6 clears it!
      rt.modules.supply({ actor: "s_builder", roomId: "room_personal", query: "bullet points" });
      expect(rt.modules.supplyCacheStats().entries).toBeGreaterThanOrEqual(1);

      // GATE 6 (Atomic Downgrade Fence — Trigger A: External paired reader joins `personal_team` room!):
      const epochBeforeJoin = rt.store.provenance.epoch;
      await rt.bus.joinRoom({ conversationId: "room_personal", participantId: "p_s_reader" });

      expect(rt.modules.roomTrustTopology("room_personal")).toBe("shared_boundary");
      expect(rt.bus.conversations.get("room_personal")?.trustTopology).toBe("shared_boundary");
      expect(rt.store.provenance.epoch).toBeGreaterThan(epochBeforeJoin);
      expect(rt.modules.supplyCacheStats().entries).toBe(0);
      // UserCard is IMMEDIATELY blocked post-downgrade!
      expect(
        reg().recall.userCardAllowed(ucVersion, {
          actor: "s_builder",
          roomId: "room_personal",
          query: "",
        }),
      ).toBe(false);
      // CaptureWatermark downgrade fence written & pre-downgrade private chat purged (NEVER retroactively captured)!
      const fencedWm = rt.store.records<CaptureWatermark>("memory.watermarks").get("conv:room:room_personal:")!;
      expect(fencedWm.trustTopology).toBe("shared_boundary");
      expect(fencedWm.downgradeFenceSeq).toBeGreaterThanOrEqual(mAfterArchive.message.seq);
      expect(fencedWm.pendingKeys).toEqual([]);
      // Upgrading back to personal_team while external reader is present MUST fail 409!
      expect(() => rt.modules.setRoomTrustTopology("room_personal", "personal_team")).toThrow("external_reader_present");

      // GATE 6 (Trigger B: Cross-room outbound share from a second `personal_team` room atomically downgrades!):
      rt.bus.createRoom({
        id: "room_personal_2",
        title: "Personal Team 2",
        createdBy: "user",
        wakeMode: "swarm",
        trustTopology: "personal_team",
      });
      await rt.bus.joinRoom({ conversationId: "room_personal_2", participantId: "p_s_builder" });
      const mPt2 = await rt.bus.send({
        conversationId: "room_personal_2",
        senderId: "user",
        target: { kind: "room", id: "room_personal_2" },
        text: "Private design draft inside personal room 2.",
        idempotencyKey: "pt2_msg_1",
        source: "user",
      });
      const epochBeforeShare = rt.store.provenance.epoch;
      const preview = ctx().preview({
        source: "room_personal_2",
        recipient: "s_outside",
        objective: "Share excerpt outside",
        all: true,
      });
      ctx().grant(
        { source: "room_personal_2", recipient: "s_outside", objective: "Share excerpt outside", all: true },
        preview.view.preview,
        "pt2_share_key_1",
      );
      expect(rt.modules.roomTrustTopology("room_personal_2")).toBe("shared_boundary");
      expect(rt.store.provenance.epoch).toBeGreaterThan(epochBeforeShare);
      const fencedWm2 = rt.store.records<CaptureWatermark>("memory.watermarks").get("conv:room:room_personal_2:")!;
      expect(fencedWm2.downgradeFenceSeq).toBeGreaterThanOrEqual(mPt2.message.seq);
      expect(() => rt.modules.setRoomTrustTopology("room_personal_2", "personal_team")).toThrow("cross_room_share_present");
    } finally {
      rt.modules.close();
      rt.store.close();
    }
  });

  it("Controlled Project Trust Presets + Graph-First Fuzzy Traceability: zero implicit project grant, access_history logging, one-click revoke, and 6-state epistemic separation", async () => {
    const home = makeTemp("keelbay-c1-trust-trace-");
    const rt = createRuntime({ home, hydrate: true, native: () => [] });
    const call = async (actor: string, tool: string, args: unknown): Promise<any> => rt.modules.call(actor, tool, args);

    try {
      for (const [id, alias] of [
        ["s_codex", "codex"],
        ["s_claude", "claude"],
      ] as const) {
        rt.bus.registerSession({
          session: {
            id,
            provider: id === "s_codex" ? "codex" : "claude",
            harness: "cli",
            host: "terminal",
            nativeIdentity: `nat_${id}`,
            displayName: alias,
            alias,
            communicationEnabled: true,
          },
          participantId: `p_${id}`,
        });
      }
      rt.bus.createRoom({ id: "room_a", title: "Room A", createdBy: "user", wakeMode: "swarm" });
      rt.bus.createRoom({ id: "room_secret", title: "Sensitive Room", createdBy: "user", wakeMode: "swarm" });
      await rt.bus.joinRoom({ conversationId: "room_a", participantId: "p_s_codex" });
      await rt.bus.joinRoom({ conversationId: "room_secret", participantId: "p_s_codex" });

      const mA = await rt.bus.send({
        conversationId: "room_a",
        senderId: "user",
        target: { kind: "room", id: "room_a" },
        text: "Project Alpha ledger settlement uses exact integer cents.",
        idempotencyKey: "proj_a_1",
        source: "user",
      });
      await rt.bus.send({
        conversationId: "room_secret",
        senderId: "user",
        target: { kind: "room", id: "room_secret" },
        text: "TOP_SECRET_PAYROLL_KEY_999",
        idempotencyKey: "proj_sec_1",
        source: "user",
      });
      // Agent self-reported chat message (NOT a formal Work delivery!).
      await rt.bus.send({
        conversationId: "room_a",
        senderId: "p_s_codex",
        target: { kind: "room", id: "room_a" },
        text: "Self-reported note: I finished checking cache eviction latency manually.",
        idempotencyKey: "proj_self_1",
        source: "agent",
      });

      // 1) Merely adding rooms to a project MUST NOT grant `s_claude` read access!
      const proj = await call("user", "keelbay_project_set", {
        title: "Alpha Project",
        sources: ["room_a", "room_secret"],
      });
      const beforePolicySearch = await call("s_claude", "keelbay_search", {
        projectId: proj.id,
        query: "integer cents",
      });
      expect(beforePolicySearch.matches).toHaveLength(0);
      const beforePolicyTrace = await call("s_claude", "keelbay_trace_resolve", {
        projectId: proj.id,
        query: "integer cents",
      });
      expect(beforePolicyTrace.items).toHaveLength(0);

      // 2) Setting excludedSources overlapping allowedSources MUST fail 422!
      const futureIso = new Date(Date.now() + 3600_000).toISOString();
      await expect(
        call("user", "keelbay_project_trust_set", {
          projectId: proj.id,
          allowedSources: ["room_a", "room_secret"],
          excludedSources: ["room_secret"],
          targetSessions: ["s_claude"],
          expiresAt: futureIso,
        }),
      ).rejects.toThrow("excluded_source_conflict");

      // 3) Declare controlled Project Trust Preset allowing ONLY `room_a` (excluding `room_secret`).
      const policy = await call("user", "keelbay_project_trust_set", {
        projectId: proj.id,
        allowedSources: ["room_a"],
        excludedSources: ["room_secret"],
        targetSessions: ["s_claude"],
        expiresAt: futureIso,
      });
      expect(policy.grantIds).toHaveLength(1);

      const searchAllowed = await call("s_claude", "keelbay_search", {
        projectId: proj.id,
        query: "integer cents",
      });
      expect(searchAllowed.matches.length).toBeGreaterThanOrEqual(1);
      const readAllowed = await call("s_claude", "keelbay_read", { ref: searchAllowed.matches[0].ref });
      expect(readAllowed.text).toContain("integer cents");

      // Excluded sensitive room MUST stay invisible!
      const searchExcluded = await call("s_claude", "keelbay_search", {
        projectId: proj.id,
        query: "TOP_SECRET_PAYROLL_KEY_999",
      });
      expect(searchExcluded.matches).toHaveLength(0);

      // Every project-trust read MUST appear in `keelbay_access_history`!
      const history = await call("user", "keelbay_access_history", {
        type: "grant",
        id: policy.grantIds[0],
      });
      expect(history.total).toBe(1);
      expect(history.recipients[0]).toMatchObject({ actor: "s_claude", reads: 1 });

      // 4) Graph-First Fuzzy Traceability across `accepted`, `delivered`, `dispatched`, `missing`, and `self_reported`!
      const wAcc = await call("user", "keelbay_plan_set", {
        roomId: "room_a",
        project: { id: proj.id, revision: proj.revision },
        objective: "Verify integer cents accounting",
        completionPolicy: "owner_acceptance",
        autoDispatch: false,
        steps: [{ id: "s1", title: "Audit ledger", assignee: "s_codex", effect: "local", produces: ["audit_doc"] }],
        idempotencyKey: "trace_w_acc",
      });
      const dAcc = await call("user", "keelbay_work_dispatch", {
        workId: wAcc.workId,
        expectedRevision: 1,
        stepId: "s1",
        idempotencyKey: "trace_d_acc",
      });
      await call("s_codex", "keelbay_work_submit", {
        workId: wAcc.workId,
        attemptId: dAcc.attemptId,
        items: [{ name: "audit_doc", text: "Verified integer cents reconciliation report." }],
        idempotencyKey: "trace_sub_acc",
      });
      const wAccGet = await call("user", "keelbay_work_get", { workId: wAcc.workId });
      await call("user", "keelbay_work_accept", {
        workId: wAcc.workId,
        expectedRevision: wAccGet.revision,
        selection: wAccGet.selection,
        note: "Accepted ledger audit",
      });

      const wDisp = await call("user", "keelbay_plan_set", {
        roomId: "room_a",
        objective: "Pending telemetry collector",
        autoDispatch: false,
        steps: [{ id: "s1", title: "Collect telemetry", assignee: "s_codex", effect: "local", produces: ["metrics"] }],
        idempotencyKey: "trace_w_disp",
      });
      await call("user", "keelbay_work_dispatch", {
        workId: wDisp.workId,
        expectedRevision: 1,
        stepId: "s1",
        idempotencyKey: "trace_d_disp",
      });

      // Authoritative graph-edge match -> `resolutionPath === "graph_edge"` with exact `"accepted"` status!
      const traceAccepted = await call("user", "keelbay_trace_resolve", {
        projectId: proj.id,
        query: "reconciliation report",
      });
      expect(traceAccepted.resolutionPath).toBe("graph_edge");
      expect(traceAccepted.items.some((i: any) => i.workId === wAcc.workId && i.status === "accepted")).toBe(true);

      // Dispatched-only work -> `"dispatched"` (NEVER `"delivered"` or `"accepted"`!)
      const traceDispatched = await call("user", "keelbay_trace_resolve", {
        roomId: "room_a",
        workId: wDisp.workId,
      });
      expect(traceDispatched.resolutionPath).toBe("graph_edge");
      expect(traceDispatched.items.some((i: any) => i.status === "dispatched")).toBe(true);

      // Missing/unknown workId -> `"missing"`!
      const traceMissing = await call("user", "keelbay_trace_resolve", {
        workId: "w_nonexistent_999",
      });
      expect(traceMissing.items[0]?.status).toBe("missing");

      // Hybrid fallback ONLY when graph edges have no match -> classifies chat claim strictly as `"self_reported"`!
      const traceSelfReported = await call("user", "keelbay_trace_resolve", {
        roomId: "room_a",
        query: "cache eviction latency manually",
      });
      expect(traceSelfReported.resolutionPath).toBe("hybrid_fallback");
      expect(traceSelfReported.items[0]?.status).toBe("self_reported");

      // 5) One-click revoke of Project Trust Policy immediately kills read access and bumps policy_epoch!
      const epochBeforeRevoke = rt.store.provenance.epoch;
      const rev = await call("user", "keelbay_project_trust_revoke", { projectId: proj.id });
      expect(rev.active).toBe(false);
      expect(rev.revokedGrants).toBe(1);
      expect(rt.store.provenance.epoch).toBeGreaterThan(epochBeforeRevoke);
      await expect(call("s_claude", "keelbay_read", { ref: searchAllowed.matches[0].ref })).rejects.toThrow();
      const searchAfterRevoke = await call("s_claude", "keelbay_search", {
        projectId: proj.id,
        query: "integer cents",
      });
      expect(searchAfterRevoke.matches).toHaveLength(0);
      void mA;
    } finally {
      rt.modules.close();
      rt.store.close();
    }
  });

  it("Managed Worktree Auto-Lifecycle, Truthful AdapterCapabilityFlags, Cross-Host Recovery & AuditProjection <=220-Line Export", async () => {
    const home = makeTemp("keelbay-c1-wt-rec-");
    const { repoRoot, isolationRoot } = makeGitRepo();
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    const started = await startServer(0, { seedDemo: false, native: () => [] });
    const rt = started.runtime;
    const workSvc = rt.modules.service<WorkService>("work")!;
    const call = async (actor: string, tool: string, args: unknown): Promise<any> => rt.modules.call(actor, tool, args);

    try {
      // 1) Truthful AdapterCapabilityFlags (never faking createSession=true!)
      const dummyMcp = { command: process.execPath, args: [] as string[] };
      const codexAdapter = new NativeTurnAdapter({ id: "codex-native", dialect: codexDialect(), cli: codexCli, mcp: dummyMcp, onTurnEnd: () => {} });
      const claudeAdapter = new NativeTurnAdapter({ id: "claude-native", dialect: claudeDialect(), cli: claudeCli, mcp: dummyMcp, onTurnEnd: () => {} });
      const agyAdapter = new NativeTurnAdapter({ id: "agy-native", dialect: antigravityDialect(), cli: antigravityCli, mcp: dummyMcp, onTurnEnd: () => {} });
      const inboxAdapter = new FileInboxAdapter(join(home, "inbox"));

      expect(codexAdapter.capabilities).toMatchObject({
        discover: true,
        read: true,
        write: true,
        createSession: false,
        streamProgress: true,
        attachWorktree: true,
        uploadArtifacts: true,
      });
      expect(claudeAdapter.capabilities).toMatchObject({
        discover: true,
        read: true,
        write: true,
        createSession: false,
        streamProgress: true,
        attachWorktree: true,
        uploadArtifacts: true,
      });
      expect(agyAdapter.capabilities).toMatchObject({
        discover: true,
        read: true,
        write: false,
        createSession: false,
        streamProgress: true,
        attachWorktree: false,
        uploadArtifacts: false,
      });
      expect(inboxAdapter.capabilities).toMatchObject({
        createSession: false,
        streamProgress: false,
        attachWorktree: false,
        uploadArtifacts: false,
      });

      // 2) Managed worktree auto-lifecycle + cross-host recovery (`WorkRecovery.reassign` + `WorktreeRegistry.rebind` + `HandoffBrief`)
      for (const [id, alias, provider] of [
        ["s_codex", "codex", "codex"],
        ["s_claude", "claude", "claude"],
        ["s_rev_a", "rev_a", "codex"],
        ["s_rev_b", "rev_b", "claude"],
      ] as const) {
        rt.bus.registerSession({
          session: {
            id,
            provider,
            harness: "cli",
            host: "terminal",
            nativeIdentity: `nat_${id}`,
            displayName: alias,
            alias,
            communicationEnabled: true,
          },
          participantId: `p_${id}`,
        });
      }
      rt.bus.createRoom({
        id: "room_dev",
        title: "Dev Room",
        createdBy: "user",
        wakeMode: "swarm",
        trustTopology: "personal_team",
      });
      for (const p of ["p_s_codex", "p_s_claude", "p_s_rev_a", "p_s_rev_b"]) {
        await rt.bus.joinRoom({ conversationId: "room_dev", participantId: p });
      }

      const plan = await call("user", "keelbay_plan_set", {
        roomId: "room_dev",
        objective: "Implement managed worktree feature with dual independent review",
        completionPolicy: "owner_acceptance",
        autoDispatch: false,
        steps: [
          { id: "impl", title: "Implement patch", assignee: "s_codex", effect: "local", produces: ["patch_summary"] },
          {
            id: "rev_a",
            title: "Arch review",
            assignee: "s_rev_a",
            effect: "local",
            reviewMode: "independent",
            requireInputReview: true,
            dependsOn: ["impl"],
            inputs: [{ stepId: "impl", item: "patch_summary", review: "target" }],
            produces: ["v_a"],
          },
          {
            id: "rev_b",
            title: "Quant review",
            assignee: "s_rev_b",
            effect: "local",
            reviewMode: "independent",
            requireInputReview: true,
            dependsOn: ["impl"],
            inputs: [{ stepId: "impl", item: "patch_summary", review: "target" }],
            produces: ["v_b"],
          },
        ],
        idempotencyKey: "c1_wt_plan_1",
      });

      // Provision managed=true worktree for `(plan.workId, "impl", "s_codex")`
      const wtManaged = await call("user", "keelbay_worktree_ensure_managed", {
        repoRoot,
        isolationRoot,
        workId: plan.workId,
        stepId: "impl",
        sessionId: "s_codex",
      });
      expect(wtManaged.managed).toBe(true);
      expect(wtManaged.boundSessionId).toBe("s_codex");

      // Dispatch `impl` to `s_codex`, write uncommitted work in worktree, then simulate crash (`turnEnded: missing_result`)!
      const d1 = await call("user", "keelbay_work_dispatch", {
        workId: plan.workId,
        expectedRevision: 1,
        stepId: "impl",
        idempotencyKey: "c1_wt_d1",
      });
      writeFileSync(join(wtManaged.worktreePath, "feature.ts"), "export const partialWork = 42;\n", "utf8");
      const wBeforeCrash = rt.store.records<any>("work").get(plan.workId)!;
      const implAttempt = wBeforeCrash.attempts.find((a: any) => a.id === d1.attemptId)!;
      rt.store.command(rt.bus, (tx) => {
        implAttempt.turnEnded = { outcome: "no_result", at: new Date().toISOString() };
        rt.store.putRecord(tx, "work", plan.workId, wBeforeCrash);
      });

      // Auto-cleanup BEFORE acceptance MUST protect the dirty/unaccepted managed worktree!
      const cleanupEarly = await call("user", "keelbay_worktree_cleanup_managed", { workId: plan.workId });
      expect(cleanupEarly.removed).toEqual([]);
      expect(cleanupEarly.protected[0]).toMatchObject({ worktreeId: wtManaged.id, reason: "dirty_worktree_protected" });
      expect(existsSync(wtManaged.worktreePath)).toBe(true);

      // Cross-host takeover: `WorkRecovery.reassign` moves `impl` from `s_codex` -> `s_claude` AND auto-rebinds `wtManaged`!
      const viewCrash = await call("user", "keelbay_work_get", { workId: plan.workId });
      const implStepView = viewCrash.steps.find((s: any) => s.id === "impl");
      const claudeChoice = implStepView.recovery.choices.find((c: any) => c.sessionId === "s_claude");
      expect(claudeChoice).toBeDefined();
      const reassigned = await call("user", "keelbay_work_dispatch", {
        workId: plan.workId,
        expectedRevision: viewCrash.revision,
        stepId: "impl",
        retryOf: d1.attemptId,
        reason: "Codex crashed mid-turn; handing off isolated worktree to Claude",
        replacement: { sessionId: "s_claude", preview: claudeChoice.preview },
        idempotencyKey: "c1_wt_reassign_claude",
      });
      // Worktree automatically rebound to `s_claude` with uncommitted `feature.ts` 100% preserved!
      const wtAfterRebind = workSvc.worktrees.get(wtManaged.id);
      expect(wtAfterRebind.boundSessionId).toBe("s_claude");
      expect(existsSync(join(wtManaged.worktreePath, "feature.ts"))).toBe(true);

      // Replacement host `s_claude` reads HandoffBrief cleanly!
      const brief = await call("s_claude", "keelbay_handoff_brief", { workId: plan.workId });
      expect(brief.objectives[0]?.workId).toBe(plan.workId);
      expect(brief.steps.find((s: any) => s.stepId === "impl")?.assigneeSessionId).toBe("s_claude");

      // Commit the work in worktree (making it clean ahead-of-base) & submit from `s_claude`!
      git(wtManaged.worktreePath, ["add", "."]);
      git(wtManaged.worktreePath, ["commit", "-m", "claude finished feature"]);
      const wReassigned = await call("s_claude", "keelbay_work_get", { workId: plan.workId });
      const newAttemptId = wReassigned.steps.find((s: any) => s.id === "impl").current;
      expect(newAttemptId).toBeTruthy();
      expect(newAttemptId).not.toBe(d1.attemptId);
      await call("s_claude", "keelbay_work_submit", {
        workId: plan.workId,
        attemptId: newAttemptId,
        items: [{ name: "patch_summary", text: "Feature implemented cleanly in feature.ts" }],
        idempotencyKey: "c1_wt_sub_claude",
      });

      // Multi-seat parallel review (`rev_a` + `rev_b`) on exact `candidateDigest` with zero double-dispatch!
      const wSubmitted = await call("user", "keelbay_work_get", { workId: plan.workId });
      const prodItem = wSubmitted.steps.find((s: any) => s.id === "impl").attempt.items[0];
      await call("user", "keelbay_work_dispatch", {
        workId: plan.workId,
        expectedRevision: wSubmitted.revision,
        stepId: "rev_a",
        idempotencyKey: "c1_rev_a_disp",
      });
      await call("user", "keelbay_work_dispatch", {
        workId: plan.workId,
        expectedRevision: wSubmitted.revision,
        stepId: "rev_b",
        idempotencyKey: "c1_rev_b_disp",
      });
      // Attempting a duplicate dispatch on `rev_a` for the same candidateDigest MUST fail (`attempt_still_active`)!
      await expect(
        call("user", "keelbay_work_dispatch", {
          workId: plan.workId,
          expectedRevision: wSubmitted.revision,
          stepId: "rev_a",
          idempotencyKey: "c1_rev_a_dup",
        }),
      ).rejects.toThrow();

      for (const [revActor, revStepId, itemName] of [
        ["s_rev_a", "rev_a", "v_a"],
        ["s_rev_b", "rev_b", "v_b"],
      ] as const) {
        const rv = await call(revActor, "keelbay_work_get", { workId: plan.workId });
        const st = rv.steps.find((s: any) => s.id === revStepId);
        await call(revActor, "keelbay_work_open", { workId: plan.workId, attemptId: st.current, ref: prodItem.ref });
        await call(revActor, "keelbay_work_submit", {
          workId: plan.workId,
          attemptId: st.current,
          consumed: [prodItem.ref],
          attestations: [{ ref: prodItem.ref, contentHash: prodItem.contentHash, verdict: "confirmed", note: "Verified" }],
          items: [{ name: itemName, text: `${revStepId} PASS` }],
          idempotencyKey: `c1_sub_${revStepId}`,
        });
      }

      // AuditProjection: executor read-only, consensus === "passed", Markdown export <= 220 lines!
      const execProj = await call("s_claude", "keelbay_audit_projection", { workId: plan.workId, format: "both" });
      expect(execProj.derivedOnly).toBe(true);
      expect(execProj.writable).toBe(false);
      expect(execProj.candidates[0]?.consensus).toBe("passed");
      expect((execProj.markdown ?? "").split("\n").length).toBeLessThanOrEqual(MAX_AUDIT_MARKDOWN_LINES);

      // Verify bloat guard strictly enforces `<= 220` lines even on massive 40-candidate projections!
      const bloated = {
        ...execProj,
        candidates: Array.from({ length: 40 }, (_, i) => ({
          ...execProj.candidates[0],
          producerStepId: `step_${i}`,
          currentVerdicts: Array.from({ length: 5 }, (__, j) => ({
            ...execProj.candidates[0].currentVerdicts[0],
            reviewStepId: `rev_${i}_${j}`,
            changeRequests: [{ ref: `output:a/f${j}`, reason: "Check line detail" }],
          })),
        })),
      };
      const mdBounded = renderAuditProjectionMarkdown(bloated, MAX_AUDIT_MARKDOWN_LINES);
      const mdLines = mdBounded.split("\n");
      expect(mdLines.length).toBeLessThanOrEqual(MAX_AUDIT_MARKDOWN_LINES);
      expect(mdLines.at(-1)).toContain("truncated:");

      // Verify HTTP `GET /api/works/:id/audit-markdown` & `GET /api/agent/:session/room`!
      const mdRes = await fixtureRequest(`http://127.0.0.1:${started.port}/api/works/${plan.workId}/audit-markdown`);
      expect(mdRes.status).toBe(200);
      expect(mdRes.headers.get("content-type")).toContain("text/markdown");
      const mdBody = await mdRes.text();
      expect(mdBody).toContain(`# Audit Projection · ${plan.workId}`);
      expect(mdBody.split("\n").length).toBeLessThanOrEqual(MAX_AUDIT_MARKDOWN_LINES);

      rt.bindings.refresh();
      const agentToken = readFileSync(
        credentialPath(home, `http://127.0.0.1:${started.port}`, "s_claude")!,
        "utf8",
      ).trim();
      const roomRes = await fetch(`http://127.0.0.1:${started.port}/api/agent/s_claude/room`, {
        headers: { Authorization: `Bearer ${agentToken}` },
      });
      expect(roomRes.status).toBe(200);
      const roomJson = (await roomRes.json()) as any;
      expect(roomJson.rooms[0].trustTopology).toBe("personal_team");
      const claudeMember = roomJson.rooms[0].members.find((m: any) => m.alias === "claude");
      expect(claudeMember.capabilities.createSession).toBe(false);
      expect(claudeMember.boundWorktrees[0]?.id).toBe(wtManaged.id);

      // Owner accepts work -> NOW `autoCleanupManaged` cleanly removes the clean effectively-accepted `managed: true` worktree!
      const wReadyAccept = await call("user", "keelbay_work_get", { workId: plan.workId });
      await call("user", "keelbay_work_accept", {
        workId: plan.workId,
        expectedRevision: wReadyAccept.revision,
        selection: wReadyAccept.selection,
        note: "Accepted after dual independent review",
      });
      const cleanupAfterAccept = await call("user", "keelbay_worktree_cleanup_managed", { workId: plan.workId });
      expect(cleanupAfterAccept.removed).toEqual([wtManaged.id]);
      expect(cleanupAfterAccept.protected).toEqual([]);
      expect(existsSync(wtManaged.worktreePath)).toBe(false);
      void reassigned;
    } finally {
      started.server.closeAllConnections();
      await new Promise((r) => started.server.close(r));
      rt.modules.close();
      rt.store.close();
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
    }
  });

  it("Uncertain delivery contract: never auto-retries unknown side effects, verifies via read-only evidenceFor readback", async () => {
    const home = makeTemp("keelbay-c1-uncertain-");
    const db = join(home, "keelbay.db");
    const store = new SqliteSnapshotStore(db);
    try {
      let injectCalls = 0;
      let verifyCalls = 0;
      let verifyPresent = false;
      const bus = store.load(
        new MemoryBus({
          writer: store,
          inject: async () => {
            injectCalls += 1;
            return { ok: false, uncertain: true, error: "host_connection_dropped_after_write" };
          },
          verify: async () => {
            verifyCalls += 1;
            if (!verifyPresent) return { status: "unknown" };
            return { status: "present", proof: "native_confirmed", nativeMessageId: "native_readback_99" };
          },
        }),
      );
      bus.registerSession({
        session: {
          id: "s_ext",
          provider: "codex",
          harness: "cli",
          host: "terminal",
          nativeIdentity: "nat_ext",
          displayName: "External Codex",
          alias: "ext",
          communicationEnabled: true,
        },
        participantId: "p_ext",
      });
      bus.createRoom({ id: "r_unc", title: "Uncertain Recovery Room", createdBy: "user", wakeMode: "swarm" });
      await bus.joinRoom({ conversationId: "r_unc", participantId: "p_ext" });

      const sent = await bus.send({
        conversationId: "r_unc",
        senderId: "user",
        target: { kind: "room", id: "r_unc" },
        text: "Apply side-effectful migration step",
        mentionParticipantIds: ["p_ext"],
        idempotencyKey: "unc_1",
        source: "user",
      });
      const deliveryId = sent.deliveries[0]!.id;
      expect(injectCalls).toBe(1);
      expect(bus.getDelivery(deliveryId)?.state).toBe("uncertain");
      // Uncertain delivery stays hot in `activeDeliveries()`.
      expect(bus.activeDeliveries().map((d) => d.id)).toContain(deliveryId);

      // Subsequent readiness wakeups & reconcile sweeps MUST ONLY run read-only verifyHook, NEVER re-invoke injectHook!
      await bus.markSessionReady("s_ext");
      const changedUnknown = await bus.reconcileUncertain();
      expect(changedUnknown).toBe(false);
      expect(injectCalls).toBe(1);
      expect(verifyCalls).toBeGreaterThanOrEqual(1);
      expect(bus.getDelivery(deliveryId)?.state).toBe("uncertain");

      // Once native readback confirms the write, reconcileUncertain settles to `submitted` with ZERO duplicate inject!
      verifyPresent = true;
      const changedPresent = await bus.reconcileUncertain();
      expect(changedPresent).toBe(true);
      expect(injectCalls).toBe(1);
      expect(bus.getDelivery(deliveryId)?.state).toBe("submitted");
      expect(bus.receiptsForDelivery(deliveryId).some((r) => r.proofLevel === "native_confirmed" && r.nativeMessageId === "native_readback_99")).toBe(true);
    } finally {
      store.close();
    }
  });

  it("v2 P1-1 (P1-PG-C1-01 / AQR-PC1-01 / AQR-PC1-02): per-Host supplyCache isolation, wall-clock expiresAt invalidation without clearCache/epoch change, and async epoch drift write-back guard", async () => {
    const homeA = makeTemp("keelbay-c1-v2-hostA-");
    const homeB = makeTemp("keelbay-c1-v2-hostB-");
    const rtA = createRuntime({ home: homeA, hydrate: true, native: () => [] });
    const rtB = createRuntime({ home: homeB, hydrate: true, native: () => [] });
    const callA = async (actor: string, tool: string, args: unknown): Promise<any> => rtA.modules.call(actor, tool, args);
    const callB = async (actor: string, tool: string, args: unknown): Promise<any> => rtB.modules.call(actor, tool, args);
    try {
      // Seed identical session & room IDs in both independent runtimes within the same process.
      for (const rt of [rtA, rtB]) {
        rt.bus.registerSession({
          session: {
            id: "s1",
            provider: "codex",
            harness: "cli",
            host: "terminal",
            nativeIdentity: "nat_s1",
            displayName: "Codex 1",
            alias: "codex1",
            communicationEnabled: true,
          },
          participantId: "p1",
        });
        rt.bus.createRoom({ id: "r_same", title: "Same Room", createdBy: "user", wakeMode: "swarm" });
        await rt.bus.joinRoom({ conversationId: "r_same", participantId: "p1" });
      }
      for (const call of [callA, callB]) {
        await call("user", "keelbay_learning_configure", {
          expectedRevision: 0,
          enabled: ["memory", "individual"],
          autoCapture: true,
          backfill: "on",
          dailySteps: 200,
          idleSeconds: 1,
          paused: false,
          models: {
            bindings: defaultModelBindings({ codex: false, antigravity: true })!,
            dailyCalls: 100,
            perRoot: 20,
            timeoutSeconds: 60,
          },
        });
      }

      // 1) Cross-Host isolation (AQR-PC1-02): adopt secret memory ONLY in rtA.
      const msgSecret = await rtA.bus.send({
        conversationId: "r_same",
        senderId: "user",
        target: { kind: "room", id: "r_same" },
        text: "TOP_SECRET_WORKSPACE_A_ONLY_4242",
        idempotencyKey: "sec_a_1",
        source: "user",
      });
      let gSecret = "";
      rtA.store.command(rtA.bus, (tx) => {
        gSecret = rtA.modules.service<Context>("context")!.issueAutoLearningGrant(tx, {
          source: "r_same",
          key: `${msgSecret.message.id}@${msgSecret.message.revision}`,
          recipient: "s1",
        })!;
      });
      const propSecret = await callA("user", "keelbay_memory_propose", {
        grants: [gSecret],
        kind: "decision",
        topic: "secret-a",
        content: "TOP_SECRET_WORKSPACE_A_ONLY_4242",
        scope: { kind: "room", id: "r_same" },
      });
      await callA("user", "keelbay_asset_decide", {
        assetId: propSecret.assetId,
        version: propSecret.id,
        hash: propSecret.hash,
        expectedRevision: propSecret.revision,
        action: "adopt",
        reason: "Adopt secret in rtA only",
      });

      // Align rtB provenance epoch with rtA to verify identical key inputs still NEVER leak across Hosts!
      const supplyA1 = await rtA.modules.supply({ actor: "s1", roomId: "r_same", query: "secret-a" });
      expect(supplyA1.resources.some((r) => r.content.includes("TOP_SECRET_WORKSPACE_A_ONLY_4242"))).toBe(true);
      expect(rtA.modules.supplyCacheStats().entries).toBeGreaterThanOrEqual(1);

      const supplyB = await rtB.modules.supply({ actor: "s1", roomId: "r_same", query: "secret-a" });
      expect(supplyB.resources).toEqual([]);
      expect(JSON.stringify(supplyB)).not.toContain("TOP_SECRET_WORKSPACE_A_ONLY_4242");

      // 2) Wall-clock `AssetVersion.expiresAt` invalidation WITHOUT `clearSupplyCache()` or `policy_epoch` bump (AQR-PC1-01):
      const msgEph = await rtA.bus.send({
        conversationId: "r_same",
        senderId: "user",
        target: { kind: "room", id: "r_same" },
        text: "SECRET_EPHEMERAL_TOKEN_9911",
        idempotencyKey: "eph_a_1",
        source: "user",
      });
      let gEph = "";
      rtA.store.command(rtA.bus, (tx) => {
        gEph = rtA.modules.service<Context>("context")!.issueAutoLearningGrant(tx, {
          source: "r_same",
          key: `${msgEph.message.id}@${msgEph.message.revision}`,
          recipient: "s1",
        })!;
      });
      const shortExpiry = new Date(Date.now() + 260).toISOString();
      const propEph = await callA("user", "keelbay_memory_propose", {
        grants: [gEph],
        kind: "decision",
        topic: "ephemeral-tok",
        content: "SECRET_EPHEMERAL_TOKEN_9911",
        scope: { kind: "room", id: "r_same" },
        expiresAt: shortExpiry,
      });
      await callA("user", "keelbay_asset_decide", {
        assetId: propEph.assetId,
        version: propEph.id,
        hash: propEph.hash,
        expectedRevision: propEph.revision,
        action: "adopt",
        reason: "Short-lived token",
      });

      const workEph = await callA("user", "keelbay_plan_set", {
        roomId: "r_same",
        objective: "Check ephemeral-tok handling",
        autoDispatch: false,
        steps: [{ id: "s1", title: "Check ephemeral-tok", assignee: "s1", effect: "local", produces: ["out"] }],
        idempotencyKey: "work_eph_1",
      });
      await callA("user", "keelbay_work_dispatch", {
        workId: workEph.workId,
        expectedRevision: 1,
        stepId: "s1",
        idempotencyKey: "work_eph_d1",
      });

      const epochBeforeExpire = rtA.store.provenance.epoch;
      // Before expiry: BOTH `host.supply()` and `keelbay_work_get` serve the live token and populate cache!
      const beforeSupply = await rtA.modules.supply({ actor: "s1", roomId: "r_same", query: "ephemeral-tok" });
      expect(beforeSupply.resources.some((r) => r.content.includes("SECRET_EPHEMERAL_TOKEN_9911"))).toBe(true);
      const beforeWork = await callA("s1", "keelbay_work_get", { workId: workEph.workId });
      expect(JSON.stringify(beforeWork.steps[0].resources ?? [])).toContain("SECRET_EPHEMERAL_TOKEN_9911");

      // Wait strictly past wall-clock expiry WITHOUT calling `clearSupplyCache()` or mutating DB!
      await new Promise((r) => setTimeout(r, 340));
      expect(rtA.store.provenance.epoch).toBe(epochBeforeExpire);

      const afterSupply = await rtA.modules.supply({ actor: "s1", roomId: "r_same", query: "ephemeral-tok" });
      expect(JSON.stringify(afterSupply)).not.toContain("SECRET_EPHEMERAL_TOKEN_9911");
      const afterWork = await callA("s1", "keelbay_work_get", { workId: workEph.workId });
      expect(JSON.stringify(afterWork.steps[0].resources ?? [])).not.toContain("SECRET_EPHEMERAL_TOKEN_9911");

      // 3) Derived `v.parents` expiry + `scope.recipients` grant expiry (`MCA-PG-C1V2-04`):
      const ctxA = rtA.modules.service<Context>("context")!;
      const mParent = await rtA.bus.send({
        conversationId: "r_same",
        senderId: "user",
        target: { kind: "room", id: "r_same" },
        text: "Parent lineage fact PARENT_EXP_7711.",
        idempotencyKey: "m_parent_exp",
        source: "user",
      });
      const mChild = await rtA.bus.send({
        conversationId: "r_same",
        senderId: "user",
        target: { kind: "room", id: "r_same" },
        text: "Derived child fact CHILD_EXP_8822.",
        idempotencyKey: "m_child_exp",
        source: "user",
      });
      let gParent = "";
      let gChild = "";
      rtA.store.command(rtA.bus, (tx) => {
        gParent = ctxA.issueAutoLearningGrant(tx, {
          source: "r_same",
          key: `${mParent.message.id}@${mParent.message.revision}`,
          recipient: "s1",
        })!;
        gChild = ctxA.issueAutoLearningGrant(tx, {
          source: "r_same",
          key: `${mChild.message.id}@${mChild.message.revision}`,
          recipient: "s1",
        })!;
      });
      const parentExpIso = new Date(Date.now() + 260).toISOString();
      const propParent = await callA("user", "keelbay_memory_propose", {
        grants: [gParent],
        kind: "fact",
        topic: "parent-lineage",
        content: "Parent lineage fact PARENT_EXP_7711.",
        scope: { kind: "room", id: "r_same" },
        expiresAt: parentExpIso,
      });
      await callA("user", "keelbay_asset_decide", {
        assetId: propParent.assetId,
        version: propParent.id,
        hash: propParent.hash,
        expectedRevision: propParent.revision,
        action: "adopt",
        reason: "Adopt short-lived parent",
      });
      const propChild = await callA("user", "keelbay_memory_propose", {
        grants: [gChild],
        parents: [propParent.id],
        kind: "fact",
        topic: "child-lineage",
        content: "Derived child fact CHILD_EXP_8822.",
        scope: { kind: "room", id: "r_same" },
      });
      await callA("user", "keelbay_asset_decide", {
        assetId: propChild.assetId,
        version: propChild.id,
        hash: propChild.hash,
        expectedRevision: propChild.revision,
        action: "adopt",
        reason: "Adopt derived child without own expiresAt",
      });
      const epochBeforeParentExp = rtA.store.provenance.epoch;
      const beforeParentExp = await rtA.modules.supply({ actor: "s1", roomId: "r_same", query: "child-lineage" });
      expect(beforeParentExp.resources.some((r) => r.content.includes("CHILD_EXP_8822"))).toBe(true);
      await new Promise((r) => setTimeout(r, 320));
      expect(rtA.store.provenance.epoch).toBe(epochBeforeParentExp);
      const afterParentExp = await rtA.modules.supply({ actor: "s1", roomId: "r_same", query: "child-lineage" });
      expect(JSON.stringify(afterParentExp)).not.toContain("CHILD_EXP_8822");

      // Also verify `scope.recipients` active grant TTL folds into `minExpiresAtMs`:
      rtA.bus.registerSession({
        session: {
          id: "s_rec",
          provider: "claude",
          harness: "cli",
          host: "terminal",
          nativeIdentity: "nat_s_rec",
          displayName: "rec",
          alias: "rec",
          communicationEnabled: true,
        },
        participantId: "p_s_rec",
      });
      rtA.bus.createRoom({ id: "r_other", title: "Other Room", createdBy: "user", wakeMode: "swarm" });
      await rtA.bus.joinRoom({ conversationId: "r_other", participantId: "p_s_rec" });
      await rtA.bus.send({
        conversationId: "r_other",
        senderId: "user",
        target: { kind: "room", id: "r_other" },
        text: "Seed message for short recipient grant TTL check.",
        idempotencyKey: "m_rec_ttl_seed",
        source: "user",
      });
      const recExpIso = new Date(Date.now() + 260).toISOString();
      const recPrev = ctxA.preview({
        source: "r_other",
        recipient: "s_rec",
        objective: "Short recipient grant TTL",
        all: true,
        expiresAt: recExpIso,
      });
      ctxA.grant(
        { source: "r_other", recipient: "s_rec", objective: "Short recipient grant TTL", all: true, expiresAt: recExpIso },
        recPrev.view.preview,
        "rec_ttl_grant_1",
      );
      rtA.modules.clearSupplyCache();
      let supCalls = 0;
      const origMemSupA = (rtA.modules as any).supplements.get("memory");
      (rtA.modules as any).supplements.set("memory", (scope: any) => {
        supCalls += 1;
        return origMemSupA(scope);
      });
      try {
        await rtA.modules.supply({ actor: "s1", roomId: "r_same", query: "alpha", recipients: new Set(["s_rec"]) });
        await rtA.modules.supply({ actor: "s1", roomId: "r_same", query: "alpha", recipients: new Set(["s_rec"]) });
        expect(supCalls).toBe(1); // Cache hit before `s_rec` grant expires!
        const epochBeforeRecExp = rtA.store.provenance.epoch;
        await new Promise((r) => setTimeout(r, 320));
        expect(rtA.store.provenance.epoch).toBe(epochBeforeRecExp);
        await rtA.modules.supply({ actor: "s1", roomId: "r_same", query: "alpha", recipients: new Set(["s_rec"]) });
        expect(supCalls).toBe(2); // Expired cache entry evicted immediately on `read()`!
      } finally {
        if (origMemSupA) (rtA.modules as any).supplements.set("memory", origMemSupA);
      }

      // 4) Async epoch drift write-back guard (P1-PG-C1-01):
      rtB.modules.clearSupplyCache();
      const origMemSup = (rtB.modules as any).supplements.get("memory");
      (rtB.modules as any).supplements.set("memory", async () => {
        // Advance provenance epoch mid-await (simulating concurrent revocation while async MLX runs)!
        rtB.store.command(rtB.bus, (tx) => {
          rtB.store.putRecord(tx, "historyGrants", "drift_probe", { id: "drift_probe", state: "revoked" });
        });
        return [];
      });
      try {
        await rtB.modules.supply({ actor: "s1", roomId: "r_same", query: "async-drift" });
        expect(rtB.modules.supplyCacheStats().entries).toBe(0);
      } finally {
        if (origMemSup) (rtB.modules as any).supplements.set("memory", origMemSup);
      }
    } finally {
      rtA.modules.close();
      rtA.store.close();
      rtB.modules.close();
      rtB.store.close();
    }
  });

  it("v2 P1-2, P1-3, P1-4, P1-6, P2-1, P2-2 & P2-3: room worktree isolation, Gate 6 in-flight backfill fence, async personal_team UserCard scope, blind trace zero-leak & indexed lookup, exitRoom downgrade, and cold receipt trim", async () => {
    const home = makeTemp("keelbay-c1-v2-all-");
    const { repoRoot, isolationRoot } = makeGitRepo("keelbay-c1-v2-repo-");
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    const started = await startServer(0, { seedDemo: false, native: () => [] });
    const rt = started.runtime;
    const reg = () => rt.modules.service<Registry>("learning")!;
    const mem = () => rt.modules.service<MemoryMaintainer>("memory")!;
    const ctx = () => rt.modules.service<Context>("context")!;
    const call = async (actor: string, tool: string, args: unknown): Promise<any> => rt.modules.call(actor, tool, args);
    let blindOpenSpy: ReturnType<typeof vi.spyOn> | undefined;
    let blindBindSpy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      for (const [id, alias, provider] of [
        ["s_lead", "lead", "codex"],
        ["s_builder", "builder", "claude"],
        ["s_rev_a", "rev_a", "codex"],
        ["s_rev_b", "rev_b", "claude"],
        ["s_reader", "ext_reader", "reader"],
      ] as const) {
        rt.bus.registerSession({
          session: {
            id,
            provider,
            harness: "cli",
            host: "terminal",
            nativeIdentity: `nat_${id}`,
            displayName: alias,
            alias,
            communicationEnabled: true,
          },
          participantId: `p_${id}`,
        });
      }

      // Configure learning for Gate 6 & async UserCard tests.
      await call("user", "keelbay_learning_configure", {
        expectedRevision: reg().runtime.policy.revision,
        enabled: ["memory", "individual"],
        autoCapture: true,
        backfill: "on",
        maintenance: "on",
        dailySteps: 200,
        idleSeconds: 60,
        paused: false,
        models: {
          bindings: defaultModelBindings({ codex: false, antigravity: true })!,
          dailyCalls: 100,
          perRoot: 20,
          timeoutSeconds: 60,
        },
      });

      // --- P1-2: GET /api/agent/:session/room strictly filters boundWorktrees by roomId & work.canReadWork ---
      rt.bus.createRoom({ id: "room_a", title: "Room A", createdBy: "user", wakeMode: "swarm" });
      rt.bus.createRoom({ id: "room_secret_b", title: "Secret Room B", createdBy: "user", wakeMode: "swarm" });
      for (const p of ["p_s_lead", "p_s_builder", "p_s_rev_a", "p_s_rev_b"]) {
        await rt.bus.joinRoom({ conversationId: "room_a", participantId: p });
      }
      await rt.bus.joinRoom({ conversationId: "room_secret_b", participantId: "p_s_builder" });

      const blindPort = rt.modules.service<any>("blind-drafts");
      blindOpenSpy = vi.spyOn(blindPort, "open").mockImplementation((_w: any, step: any) =>
        step.blindDraftId === "seal_blind_r1" || step.blindDraftId === "seal_blind_r2"
          ? {
              digest: "b".repeat(64),
              at: new Date().toISOString(),
              text: "sealed blind first answer",
              route: { provider: "codex", model: "gpt-5" },
              jobId: `job_${step.id}`,
            }
          : undefined,
      );
      blindBindSpy = vi.spyOn(blindPort, "bind").mockImplementation(() => {});

      const planA = await call("user", "keelbay_plan_set", {
        roomId: "room_a",
        objective: "Room A work with blind review",
        completionPolicy: "owner_acceptance",
        autoDispatch: false,
        steps: [
          { id: "impl", title: "Build A", assignee: "s_builder", effect: "local", produces: ["artifact_a"] },
          {
            id: "blind_r1",
            title: "Blind R1",
            assignee: "s_rev_a",
            effect: "local",
            reviewMode: "blind",
            blindDraftId: "seal_blind_r1",
            requireInputReview: true,
            dependsOn: ["impl"],
            inputs: [{ stepId: "impl", item: "artifact_a", review: "target" }],
            produces: ["verdict_r1"],
          },
          {
            id: "blind_r2",
            title: "Blind R2",
            assignee: "s_rev_b",
            effect: "local",
            reviewMode: "blind",
            blindDraftId: "seal_blind_r2",
            requireInputReview: true,
            dependsOn: ["impl"],
            inputs: [{ stepId: "impl", item: "artifact_a", review: "target" }],
            produces: ["verdict_r2"],
          },
        ],
        idempotencyKey: "v2_plan_a",
      });
      const planB = await call("user", "keelbay_plan_set", {
        roomId: "room_secret_b",
        objective: "Top Secret Room B work",
        autoDispatch: false,
        steps: [{ id: "sec", title: "Secret impl", assignee: "s_builder", effect: "local", produces: ["sec_out"] }],
        idempotencyKey: "v2_plan_b",
      });

      const wtRoomA = await call("user", "keelbay_worktree_ensure_managed", {
        repoRoot,
        isolationRoot,
        workId: planA.workId,
        stepId: "impl",
        sessionId: "s_builder",
        slug: "wt-room-a",
      });
      const wtRoomB = await call("user", "keelbay_worktree_ensure_managed", {
        repoRoot,
        isolationRoot,
        workId: planB.workId,
        stepId: "sec",
        sessionId: "s_builder",
        slug: "wt-secret-b",
      });
      const wtUnbound = await call("user", "keelbay_worktree_create", {
        repoRoot,
        isolationRoot,
        slug: "wt-unbound",
        boundSessionId: "s_builder",
      });

      // Dispatch impl & submit so s_rev_a has an authorized attempt in planA (canReadWork === true).
      const dImpl = await call("user", "keelbay_work_dispatch", {
        workId: planA.workId,
        expectedRevision: 1,
        stepId: "impl",
        idempotencyKey: "v2_d_impl",
      });
      await call("s_builder", "keelbay_work_submit", {
        workId: planA.workId,
        attemptId: dImpl.attemptId,
        items: [{ name: "artifact_a", text: "Candidate output A" }],
        idempotencyKey: "v2_sub_impl",
      });
      const wAfterImpl = await call("user", "keelbay_work_get", { workId: planA.workId });
      await call("user", "keelbay_work_dispatch", {
        workId: planA.workId,
        expectedRevision: wAfterImpl.revision,
        stepId: "blind_r1",
        idempotencyKey: "v2_d_r1",
      });
      await call("user", "keelbay_work_dispatch", {
        workId: planA.workId,
        expectedRevision: wAfterImpl.revision,
        stepId: "blind_r2",
        idempotencyKey: "v2_d_r2",
      });

      rt.bindings.refresh();
      const revAToken = readFileSync(
        credentialPath(home, `http://127.0.0.1:${started.port}`, "s_rev_a")!,
        "utf8",
      ).trim();
      const roomRes = await fetch(`http://127.0.0.1:${started.port}/api/agent/s_rev_a/room`, {
        headers: { Authorization: `Bearer ${revAToken}` },
      });
      expect(roomRes.status).toBe(200);
      const roomJson = (await roomRes.json()) as any;
      const builderInRoomA = roomJson.rooms.find((r: any) => r.roomId === "room_a").members.find((m: any) => m.alias === "builder");
      const visibleWtIds = (builderInRoomA.boundWorktrees ?? []).map((w: any) => w.id);
      expect(visibleWtIds).toEqual([wtRoomA.id]);
      expect(visibleWtIds).not.toContain(wtRoomB.id);
      expect(visibleWtIds).not.toContain(wtUnbound.id);

      // --- P1-6 & P2-2: Blind-review 1-bit side channel closure, indexed `messagesForTrace`, zero NL regex ---
      const traceBeforeR1 = await call("s_rev_b", "keelbay_trace_resolve", { workId: planA.workId });
      const r1View = await call("s_rev_a", "keelbay_work_get", { workId: planA.workId });
      const r1Step = r1View.steps.find((s: any) => s.id === "blind_r1");
      const targetItem = wAfterImpl.steps.find((s: any) => s.id === "impl").attempt.items[0];
      await call("s_rev_a", "keelbay_work_open", { workId: planA.workId, attemptId: r1Step.current, ref: targetItem.ref });
      await call("s_rev_a", "keelbay_work_submit", {
        workId: planA.workId,
        attemptId: r1Step.current,
        consumed: [targetItem.ref],
        blindDigest: "b".repeat(64),
        attestations: [{ ref: targetItem.ref, contentHash: targetItem.contentHash, verdict: "confirmed", note: "OK" }],
        items: [{ name: "verdict_r1", text: "R1 PASS" }],
        idempotencyKey: "v2_sub_r1",
      });
      const traceAfterR1 = await call("s_rev_b", "keelbay_trace_resolve", { workId: planA.workId });
      // Unsubmitted blind peer `s_rev_b` MUST observe 100% identical status & items before/after `s_rev_a` submits!
      expect(traceAfterR1.items).toEqual(traceBeforeR1.items);

      // Indexed `messagesForTrace` lookup (ZERO full-table `all()` scan!), ZERO natural-language regex (`P2-PG-C1-08`),
      // and protocol-wrapper / internal-ref sanitization (`MCA-PG-C1V2-06`) across EN + ZH + graph_edge + hybrid_fallback!
      const fakeWorkUuid = "550e8400-e29b-41d4-a716-446655440000";
      const fakeOpaqueRef = `bXNnMUA1.${fakeWorkUuid}.${"a".repeat(64)}`;
      const chatRec = await rt.bus.send({
        conversationId: "room_a",
        senderId: "p_s_builder",
        target: { kind: "room", id: "room_a" },
        text: `[Original message · v1 · msg_module_leak99]\nFrom: lead\nWork ${fakeWorkUuid} · I recommend and suggest we plan this 建议 推荐 rollout (ref=${fakeOpaqueRef}, grant:${fakeWorkUuid}).\n\n[How to reply]\nUse keelbay_send`,
        idempotencyKey: "v2_nl_regex_test",
        source: "agent",
      });
      const zhChatRec = await rt.bus.send({
        conversationId: "room_a",
        senderId: "p_s_builder",
        target: { kind: "room", id: "room_a" },
        text: `[原始消息 · v2 · msg_web_zh88]\nWork ${fakeWorkUuid} · Work order #42：完成费率核算模块 Q3 回归检查，附 output:${fakeWorkUuid}/report.md。`,
        idempotencyKey: "v4_zh_wrapper_test",
        source: "agent",
      });
      const spyAll = vi.spyOn(rt.store.messageArchive, "all");
      try {
        const traceMsgRes = await call("user", "keelbay_trace_resolve", {
          roomId: "room_a",
          traceId: chatRec.message.traceId,
        });
        expect(spyAll).not.toHaveBeenCalled();
        const chatNode = traceMsgRes.items.find((it: any) => it.kind === "message");
        expect(chatNode?.status).toBe("self_reported");
        expect(chatNode?.summary).toContain("I recommend and suggest we plan this 建议 推荐 rollout");
        expect(chatNode?.summary).not.toContain("[Original message");
        expect(chatNode?.summary).not.toContain("msg_module_leak99");
        expect(chatNode?.summary).not.toContain(fakeWorkUuid);
        expect(chatNode?.summary).not.toContain("grant:");
        expect(chatNode?.summary).not.toContain("[How to reply]");

        // ZH graph_edge check preserves ordinary business title `"Work order #42"` while stripping protocol wrappers!
        const traceZhRes = await call("user", "keelbay_trace_resolve", {
          roomId: "room_a",
          traceId: zhChatRec.message.traceId,
        });
        const zhNode = traceZhRes.items.find((it: any) => it.kind === "message");
        expect(zhNode?.status).toBe("self_reported");
        expect(zhNode?.summary).toContain("Work order #42：完成费率核算模块 Q3 回归检查");
        expect(zhNode?.summary).not.toContain("[原始消息");
        expect(zhNode?.summary).not.toContain("msg_web_zh88");
        expect(zhNode?.summary).not.toContain(fakeWorkUuid);
        expect(zhNode?.summary).not.toContain("output:");

        // Hybrid fallback path ALSO strips protocol wrappers & internal access refs while preserving ZH/EN text!
        const fallbackRes = await call("user", "keelbay_trace_resolve", {
          roomId: "room_a",
          query: "完成费率核算模块",
        });
        expect(fallbackRes.resolutionPath).toBe("hybrid_fallback");
        const fbNode = fallbackRes.items.find((it: any) => it.kind === "message");
        expect(fbNode?.status).toBe("self_reported");
        expect(fbNode?.summary).toContain("Work order #42：完成费率核算模块");
        expect(fbNode?.summary).not.toContain("[原始消息");
        expect(fbNode?.summary).not.toContain(fakeWorkUuid);
        expect(fbNode?.summary).not.toContain("output:");

        // Direct unit check on `sanitizeTraceSummary` preserving ordinary titles & stripping all internal markers.
        expect(sanitizeTraceSummary("Work order #7: Ship Q4 audit projection — 交付审核投影")).toBe(
          "Work order #7: Ship Q4 audit projection — 交付审核投影",
        );
      } finally {
        spyAll.mockRestore();
      }

      // --- P1-3 (P1-PG-C1-03 / AQR-PC1-03): Gate 6 cancels in-flight backfill jobs, retires dispatchedKeys, blocks admission & accept() ---
      rt.bus.createRoom({
        id: "room_pt_g6",
        title: "Personal G6 Test",
        createdBy: "user",
        wakeMode: "swarm",
        trustTopology: "personal_team",
      });
      await rt.bus.joinRoom({ conversationId: "room_pt_g6", participantId: "p_s_lead" });
      await rt.bus.joinRoom({ conversationId: "room_pt_g6", participantId: "p_s_builder" });

      const mPriv = await rt.bus.send({
        conversationId: "room_pt_g6",
        senderId: "user",
        target: { kind: "room", id: "room_pt_g6" },
        text: "Private pre-downgrade preference: always keep precision at 6 decimals.",
        idempotencyKey: "g6_priv_1",
        source: "user",
      });
      const privKey = `${mPriv.message.id}@${mPriv.message.revision}`;
      const fl = mem().autoCapture.flush(true);
      expect(fl.scheduledBackfill).toBe(1);
      const wmBefore = rt.store.records<CaptureWatermark>("memory.watermarks").get("conv:room:room_pt_g6:")!;
      const dispatchedJobId = Object.keys(wmBefore.dispatchedKeys ?? {})[0]!;
      expect(dispatchedJobId).toBeTruthy();
      expect(reg().runtime.job(dispatchedJobId)?.state).toBe("queued");
      const jobBeforeDowngrade = reg().runtime.job(dispatchedJobId)!;
      // Prepare the backfill step BEFORE downgrade to simulate an already in-flight model call returning AFTER downgrade!
      const preparedStep = (mem() as any).prepare(jobBeforeDowngrade.model!);

      // External reader joins -> Gate 6 fires atomically!
      await rt.bus.joinRoom({ conversationId: "room_pt_g6", participantId: "p_s_reader" });
      // 1) Queued backfill job is IMMEDIATELY cancelled!
      expect(reg().runtime.job(dispatchedJobId)?.state).toBe("cancelled");
      expect(reg().runtime.job(dispatchedJobId)?.reason).toBe("source_revoked");
      // 2) `dispatchedKeys` & `pendingKeys` purged, `reconcileDispatchedWatermarks()` recovers ZERO fenced keys!
      const wmAfter = rt.store.records<CaptureWatermark>("memory.watermarks").get("conv:room:room_pt_g6:")!;
      expect(wmAfter.dispatchedKeys).toBeUndefined();
      expect(wmAfter.pendingKeys).toEqual([]);
      expect(wmAfter.downgradeFenceSeq).toBeGreaterThanOrEqual(mPriv.message.seq);
      const rec = mem().autoCapture.reconcileDispatchedWatermarks();
      expect(rec.recovered).toBe(0);
      expect(rt.store.records<CaptureWatermark>("memory.watermarks").get("conv:room:room_pt_g6:")!.pendingKeys).toEqual([]);
      // 3) `admission.checkGrant` rejects the pre-downgrade grant!
      const grantVerdict = reg().admission.checkGrant(jobBeforeDowngrade.refs[0]!, "memory_capture");
      expect(grantVerdict).toMatchObject({ allowed: false, code: "source_revoked", detail: "downgrade_fence" });
      // 4) In-flight backfill `accept()` rejects pre-downgrade (`seq <= fence`) settlement with `source_revoked` (`MCA-PG-C1V2-01` negative pair)!
      expect(() =>
        rt.store.command(rt.bus, (tx) => {
          preparedStep.accept(
            JSON.stringify({
              entries: [
                {
                  kind: "fact",
                  topic: "precision",
                  quote: "Private pre-downgrade preference: always keep precision at 6 decimals.",
                  source: "S1",
                },
              ],
            }),
            tx,
          );
        }),
      ).toThrow("source_revoked");

      // 5) Post-downgrade NEW message (`seq > fence`) in the SAME downgraded room SUCCEEDS through `accept()` (`MCA-PG-C1V2-01` positive pair)!
      const mPost = await rt.bus.send({
        conversationId: "room_pt_g6",
        senderId: "user",
        target: { kind: "room", id: "room_pt_g6" },
        text: "Post-downgrade public note: always include checksums in releases.",
        idempotencyKey: "g6_post_1",
        source: "user",
      });
      expect(mPost.message.seq).toBeGreaterThan(wmAfter.downgradeFenceSeq!);
      const flPost = mem().autoCapture.flush(true);
      expect(flPost.scheduledBackfill).toBe(1);
      const wmPost = rt.store.records<CaptureWatermark>("memory.watermarks").get("conv:room:room_pt_g6:")!;
      const postJobId = Object.keys(wmPost.dispatchedKeys ?? {})[0]!;
      expect(postJobId).toBeTruthy();
      const postJob = reg().runtime.job(postJobId)!;
      const postStep = (mem() as any).prepare(postJob.model!);
      rt.store.command(rt.bus, (tx) => {
        postStep.accept(
          JSON.stringify({
            entries: [
              {
                kind: "fact",
                topic: "release-checksums",
                quote: "Post-downgrade public note: always include checksums in releases.",
                source: "S1",
              },
            ],
          }),
          tx,
        );
      });
      const postReview = rt.store.records<any>("memory.reviews").get(postJob.model!.key);
      expect(postReview).toBeTruthy();
      const postVersionIds = [...(postReview.candidates ?? []), ...(postReview.autoAdopted ?? [])];
      expect(postVersionIds.length).toBeGreaterThanOrEqual(1);
      expect(reg().version(postVersionIds[0])?.topic).toBe("release-checksums");

      // --- P1-4 (P1-PG-C1-04) & MCA-PG-C1V2-03: Session-scoped UserCard survives REAL async `personal_team` verification while blocked in `shared_boundary` ---
      rt.bus.createRoom({
        id: "room_pt_uc",
        title: "Personal Team Session UC",
        createdBy: "user",
        wakeMode: "swarm",
        trustTopology: "personal_team",
      });
      await rt.bus.joinRoom({ conversationId: "room_pt_uc", participantId: "p_s_lead" });
      await rt.bus.joinRoom({ conversationId: "room_pt_uc", participantId: "p_s_builder" });
      const dmLead = rt.bus.ensureDirectConversation("s_lead");
      const mDm = await rt.bus.send({
        conversationId: dmLead.id,
        senderId: "user",
        target: { kind: "room", id: dmLead.id },
        text: "Always format dates as YYYY-MM-DD in my personal workspace.",
        idempotencyKey: "uc_sess_1",
        source: "user",
      });
      const mFact = await rt.bus.send({
        conversationId: dmLead.id,
        senderId: "user",
        target: { kind: "room", id: dmLead.id },
        text: "Calendar notes use UTC timestamps for exported schedules.",
        idempotencyKey: "uc_fact_1",
        source: "user",
      });
      let gSessUc = "";
      let gFact = "";
      rt.store.command(rt.bus, (tx) => {
        gSessUc = ctx().issueAutoLearningGrant(tx, {
          source: dmLead.id,
          key: `${mDm.message.id}@${mDm.message.revision}`,
          recipient: "s_lead",
        })!;
        gFact = ctx().issueAutoLearningGrant(tx, {
          source: dmLead.id,
          key: `${mFact.message.id}@${mFact.message.revision}`,
          recipient: "s_lead",
        })!;
      });
      const propSessUc = await call("user", "keelbay_memory_propose", {
        grants: [gSessUc],
        kind: "usercard",
        topic: "iso-dates",
        content: "Always format dates as YYYY-MM-DD in my personal workspace.",
        scope: { kind: "session", id: "s_lead" },
      });
      await call("user", "keelbay_asset_decide", {
        assetId: propSessUc.assetId,
        version: propSessUc.id,
        hash: propSessUc.hash,
        expectedRevision: propSessUc.revision,
        action: "adopt",
        reason: "Adopt personal session UserCard",
      });
      const propFact = await call("user", "keelbay_memory_propose", {
        grants: [gFact],
        kind: "fact",
        topic: "calendar-notes",
        content: "Calendar notes use UTC timestamps for exported schedules.",
        scope: { kind: "workspace" },
      });
      await call("user", "keelbay_asset_decide", {
        assetId: propFact.assetId,
        version: propFact.id,
        hash: propFact.hash,
        expectedRevision: propFact.revision,
        action: "adopt",
        reason: "Adopt fact candidate to trigger async semantic rerank",
      });
      // `verifyLiveSupply` & `matchesSupplyScope` MUST keep session UserCard in `personal_team` and reject in `shared_boundary`!
      expect(
        reg().recall.verifyLiveSupply(
          "memory",
          { actor: "s_lead", roomId: "room_pt_uc", query: "dates" },
          { version: propSessUc.id },
        ),
      ).toBe(true);
      expect(
        reg().recall.verifyLiveSupply(
          "memory",
          { actor: "s_lead", roomId: "room_a", query: "dates" },
          { version: propSessUc.id },
        ),
      ).toBe(false);
      // Enable `policy.semantic: true` and mount a REAL `SemanticChannels` mock (`{ revision, rerank: async ... }`)
      // so `automatic()` genuinely enters the async `reverify()` branch (`isPromiseLike === true`)!
      await call("user", "keelbay_learning_configure", {
        expectedRevision: reg().runtime.policy.revision,
        enabled: ["memory", "individual"],
        autoCapture: true,
        backfill: "on",
        maintenance: "on",
        semantic: true,
        dailySteps: 200,
        idleSeconds: 60,
        paused: false,
      });
      let rerankCalls = 0;
      const mockSem = {
        revision: "test-1",
        rerank: async (_q: string, visible: readonly string[]) => {
          rerankCalls += 1;
          return visible.map(() => 0.9);
        },
      };
      (rt.modules as any).services.set("semantic", mockSem);
      try {
        const pPt = reg().recall.automatic("memory", { actor: "s_lead", roomId: "room_pt_uc", query: "dates" }, 12);
        expect(typeof (pPt as any)?.then).toBe("function");
        const autoPt = await pPt;
        expect(autoPt.some((s) => s.version === propSessUc.id)).toBe(true);

        const pShared = reg().recall.automatic("memory", { actor: "s_lead", roomId: "room_a", query: "dates" }, 12);
        expect(typeof (pShared as any)?.then).toBe("function");
        const autoShared = await pShared;
        expect(autoShared.some((s) => s.version === propSessUc.id)).toBe(false);
        expect(rerankCalls).toBeGreaterThanOrEqual(2);
      } finally {
        (rt.modules as any).services.delete("semantic");
      }

      // --- MCA-PG-C1V2-02 (Paired Test): Internal `auto:` learning grants on a departing member NEVER downgrade `personal_team`! ---
      rt.bus.createRoom({
        id: "room_pt_auto_exit",
        title: "Personal Auto Exit Room",
        createdBy: "user",
        wakeMode: "swarm",
        trustTopology: "personal_team",
      });
      await rt.bus.joinRoom({ conversationId: "room_pt_auto_exit", participantId: "p_s_lead" });
      await rt.bus.joinRoom({ conversationId: "room_pt_auto_exit", participantId: "p_s_builder" });
      const mAutoExit = await rt.bus.send({
        conversationId: "room_pt_auto_exit",
        senderId: "user",
        target: { kind: "room", id: "room_pt_auto_exit" },
        text: "Internal auto-capture note in personal team room.",
        idempotencyKey: "pt_auto_exit_msg_1",
        source: "user",
      });
      let autoGrantId = "";
      rt.store.command(rt.bus, (tx) => {
        autoGrantId = ctx().issueAutoLearningGrant(tx, {
          source: "room_pt_auto_exit",
          key: `${mAutoExit.message.id}@${mAutoExit.message.revision}`,
          recipient: "s_builder",
        })!;
      });
      expect(autoGrantId).toBeTruthy();
      await rt.bus.leaveRoom({ conversationId: "room_pt_auto_exit", participantId: "p_s_builder" });
      // `auto:` grant dynamically invalidates in Catalog on `leaveRoom` -> MUST NOT downgrade or lock `personal_team`!
      expect(rt.bus.conversations.get("room_pt_auto_exit")?.trustTopology).toBe("personal_team");
      expect(rt.modules.roomTrustTopology("room_pt_auto_exit")).toBe("personal_team");
      expect(rt.modules.hasOutboundCrossRoomShare("room_pt_auto_exit")).toBe(false);
      expect(rt.modules.setRoomTrustTopology("room_pt_auto_exit", "personal_team").trustTopology).toBe("personal_team");

      // --- P2-3 (AQR-PC1-04) & MCA-PG-C1V2-02 (Positive Pair): Genuine active outbound grant STILL atomically downgrades on `leaveRoom`! ---
      const mPtUc = await rt.bus.send({
        conversationId: "room_pt_uc",
        senderId: "user",
        target: { kind: "room", id: "room_pt_uc" },
        text: "Personal team working note prior to builder exit.",
        idempotencyKey: "pt_uc_msg_1",
        source: "user",
      });
      const prevPtUc2 = ctx().preview({
        source: "room_pt_uc",
        recipient: "s_builder",
        objective: "Retained grant check",
        all: true,
      });
      ctx().grant(
        { source: "room_pt_uc", recipient: "s_builder", objective: "Retained grant check", all: true },
        prevPtUc2.view.preview,
        "pt_uc_grant_builder",
      );
      // Still `personal_team` while `s_builder` is an active member of `room_pt_uc`!
      expect(rt.bus.conversations.get("room_pt_uc")?.trustTopology).toBe("personal_team");
      const epochBeforeExit = rt.store.provenance.epoch;
      await rt.bus.leaveRoom({ conversationId: "room_pt_uc", participantId: "p_s_builder" });
      // Atomic downgrade persisted on `conv.trustTopology`, `policy_epoch` bumped, and `downgradeFenceSeq` written!
      expect(rt.bus.conversations.get("room_pt_uc")?.trustTopology).toBe("shared_boundary");
      expect(rt.modules.roomTrustTopology("room_pt_uc")).toBe("shared_boundary");
      expect(rt.store.provenance.epoch).toBeGreaterThan(epochBeforeExit);
      const wmAfterExit = rt.store.records<CaptureWatermark>("memory.watermarks").get("conv:room:room_pt_uc:")!;
      expect(wmAfterExit.downgradeFenceSeq).toBeGreaterThanOrEqual(mPtUc.message.seq);
      void privKey;
    } finally {
      blindOpenSpy?.mockRestore();
      blindBindSpy?.mockRestore();
      started.server.closeAllConnections();
      await new Promise((r) => started.server.close(r));
      rt.modules.close();
      rt.store.close();
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
    }
  });
});
