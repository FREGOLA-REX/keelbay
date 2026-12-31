// Verify scope, live authorization, pagination and read receipts across every search group.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { credentialPath } from "@keelbay/mcp/local";
import { storeArtifact } from "./artifacts.js";
import { ownerKeyPath } from "./identity.js";
import { createRuntime, seedDemoRoom, type DaemonRuntime } from "./runtime.js";
import { startServer } from "./server.js";
import type { TurnOrigin } from "./modules/host.js";
import type { Registry } from "./modules/learning/registry.js";
import type { SemanticChannels } from "./modules/semantic.js";
import type { WorkService } from "./modules/work.js";

const ROOM_A = "room_dev";
const ROOM_B = "room_other";
const BUILDER = "s_builder";
const LEAD = "s_lead";
const REVIEWER = "s_reviewer";

let root = "";
let home = "";
let rt: DaemonRuntime;
let seq = 0;

const nextKey = (prefix = "rc") => `${prefix}-${++seq}`;

const call = async (
  name: string,
  body: object,
  actor = "user",
  opts?: { recheck?: () => void; origin?: TurnOrigin; reader?: { id: string; mayResume: boolean } },
) => (await rt.modules.call(actor, "keelbay_" + name, body, opts?.recheck, opts?.origin, opts?.reader)) as any;

async function restartRuntime() {
  rt.persist();
  rt.modules.close();
  rt.store.close();
  rt = createRuntime({ home, native: () => [], hydrate: true });
  await rt.modules.tick();
}

async function startWork(
  assignee: string,
  roomId = ROOM_A,
  opts: {
    objective?: string;
    completionPolicy?: "delivery" | "owner_acceptance" | "legacy";
    inputs?: object[];
    actor?: string;
    requiredItems?: string[];
  } = {},
) {
  return call(
    "work_start",
    {
      roomId,
      assignee,
      objective: opts.objective ?? `Work ${nextKey("obj")}`,
      effect: "local",
      ...(opts.completionPolicy ? { completionPolicy: opts.completionPolicy } : {}),
      requiredItems: opts.requiredItems ?? ["report"],
      inputs: opts.inputs ?? [],
      idempotencyKey: nextKey("start"),
    },
    opts.actor ?? "user",
  );
}

async function submitWork(
  w: { workId: string; attemptId: string },
  actor: string,
  text: string,
  consumed: string[] = [],
  name = "report",
) {
  return call(
    "work_submit",
    {
      workId: w.workId,
      attemptId: w.attemptId,
      consumed,
      items: [{ name, text }],
      idempotencyKey: nextKey("sub"),
    },
    actor,
  );
}

async function acceptWork(workId: string, actor = "user") {
  const view = await call("work_get", { workId }, actor);
  const res = await call(
    "work_accept",
    {
      workId,
      expectedRevision: view.revision,
      attemptIds: view.steps.map((s: any) => s.current),
      note: "accepted review",
      idempotencyKey: nextKey("acc"),
    },
    actor,
  );
  const after = await call("work_get", { workId }, actor);
  return { ...after, acceptanceId: res.acceptanceId ?? after.accepted?.id };
}

async function createApprovedWork(text: string, roomId = ROOM_A, objective?: string) {
  const w = await startWork(BUILDER, roomId, { objective });
  await submitWork(w, BUILDER, text);
  return acceptWork(w.workId);
}

async function createDeliveredWork(text: string, roomId = ROOM_A, objective?: string) {
  const w = await startWork(BUILDER, roomId, { objective, completionPolicy: "delivery" });
  await submitWork(w, BUILDER, text);
  const view = await call("work_get", { workId: w.workId });
  return { ...view, attemptId: w.attemptId };
}

async function createApprovedMemory(opts: {
  roomId: string;
  actor: string;
  topic: string;
  content: string;
  scope: { kind: "room" | "project" | "session" | "workspace"; id?: string };
}) {
  const sent = await rt.bus.send({
    conversationId: opts.roomId,
    senderId: "user",
    target: { kind: "participant", id: "user" },
    text: opts.content,
    idempotencyKey: nextKey("memsrc"),
  });
  const search = await call("search", { roomId: opts.roomId, query: "", forHandoff: true, ranked: false, limit: 30 });
  const hit = search.matches.find((m: any) => m.messageId === sent.message.id);
  expect(hit).toBeTruthy();
  const selection = {
    source: opts.roomId,
    recipient: opts.actor,
    objective: "memory source",
    refs: [hit.ref],
    allowLearning: true,
    ...(opts.scope.kind === "project" && opts.scope.id ? { projectId: opts.scope.id } : {}),
  };
  const preview = await call("context_preview", selection);
  const grant = await call("context_grant", {
    selection,
    preview: preview.preview,
    idempotencyKey: nextKey("memgrant"),
  });
  const proposed = await call("memory_propose", {
    kind: "fact",
    topic: opts.topic,
    content: opts.content,
    grants: [grant.id],
    scope: opts.scope,
  });
  const adopted = await call("asset_decide", {
    assetId: proposed.assetId,
    version: proposed.id,
    hash: proposed.hash,
    expectedRevision: proposed.revision ?? 1,
    action: "adopt",
    reason: "approved for test",
  });
  return { version: proposed.id as string, assetId: proposed.assetId as string, grantId: grant.id as string, adopted };
}

function queryDb<T>(sql: string, ...params: any[]): T[] {
  const db = new DatabaseSync(rt.paths.db, { readOnly: true });
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "keelbay-unified-retrieval-"));
  home = join(root, "daemon");
  vi.stubEnv("HOME", root);
  vi.stubEnv("KEELBAY_HOME", home);
  vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
  rt = createRuntime({ home, native: () => [], hydrate: true });
  await seedDemoRoom(rt);
  rt.bus.createRoom({ id: ROOM_B, title: "Room B", createdBy: "user" });
  for (const id of [LEAD, BUILDER, REVIEWER]) {
    await rt.bus.joinRoom({ conversationId: ROOM_B, participantId: "p_" + id.slice(2) });
  }
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(ROOM_A), roomId: ROOM_A, sessionId: LEAD, delegate: true, auto: true, accept: true });
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(ROOM_B), roomId: ROOM_B, sessionId: LEAD, delegate: true, auto: true, accept: true });
  const reg = rt.modules.service<Registry>("learning")!;
  await call("learning_configure", {
    expectedRevision: reg.runtime.policy.revision,
    enabled: ["memory", "individual", "team"],
    autoCapture: false,
    semantic: true,
    dailySteps: 800,
    idleSeconds: 60,
    paused: false,
  });
  rt.persist();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  try {
    rt.modules.close();
  } finally {
    rt.store.close();
  }
  rmSync(root, { recursive: true, force: true });
});

describe("Supply receipts, Work source links & cancel/disconnect/revocation safety", () => {
  it("records exact search_excerpts and work.history links ONLY for actually-returned message grants (0 false links, 0 read_receipts)", async () => {
    const query = "REC927";
    for (let i = 0; i < 12; i++) {
      await createApprovedWork(`${query} v${i} ` + "原始交付详情".repeat(120), ROOM_A);
    }
    rt.bus.recordNativeRead(LEAD, "test", {
      source: "local history",
      cursor: 12,
      observations: Array.from({ length: 12 }, (_, i) => ({
        nativeEventId: `evt_${i}`,
        kind: "input" as const,
        nativeTime: new Date(Date.now() - 20_000 + i * 10).toISOString(),
        text: `${query} msg${i} ` + "记录详情数据".repeat(48),
      })),
    });
    const allMsgs = await call("search", { source: LEAD, query, ranked: false, limit: 12 });
    expect(allMsgs.matches).toHaveLength(12);
    const grants: string[] = [];
    for (const row of allMsgs.matches) {
      const selection = { source: LEAD, recipient: BUILDER, objective: "audit", refs: [row.ref] };
      const preview = await call("context_preview", selection);
      const offer = await call("context_grant", { selection, preview: preview.preview, idempotencyKey: nextKey("h") });
      grants.push(offer.id);
    }
    const inFlightWork = await startWork(BUILDER, ROOM_A, { objective: "In-flight audit work" });
    const readsBefore = queryDb<{ n: number }>("SELECT count(*) AS n FROM read_receipts")[0]!.n;

    const result = await call("unified_search", { query, ranked: false, limit: 12 }, BUILDER);
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(14 * 1024);
    const returnedGrantIds = new Set<string>(result.groups.messages.map((m: any) => m.ref.split(".")[1]));
    expect(returnedGrantIds.size).toBeGreaterThan(0);
    expect(returnedGrantIds.size).toBeLessThan(12);

    const recordedExcerpts = grants.filter((id) => rt.store.reads.handoff(id, BUILDER, 1)?.excerpts);
    expect(new Set(recordedExcerpts)).toEqual(returnedGrantIds);

    const historyParents = rt.store.provenance.parents("history:" + inFlightWork.attemptId);
    const linkedGrants = new Set(historyParents.filter((k) => k.startsWith("grant:")).map((k) => k.slice(6)));
    expect(linkedGrants).toEqual(returnedGrantIds);

    const readsAfter = queryDb<{ n: number }>("SELECT count(*) AS n FROM read_receipts")[0]!.n;
    expect(readsAfter).toBe(readsBefore);
    const totalOriginals = grants.reduce((sum, id) => sum + (rt.store.reads.handoff(id, BUILDER, 1)?.reads ?? 0), 0);
    expect(totalOriginals).toBe(0);
  });

  it("memory pre-clipping records supplies ONLY for actually-returned memories, NEVER truncates content mid-body, and continues losslessly", async () => {
    const query = "MEMCLIP841";
    const createdVersions: string[] = [];
    for (let i = 0; i < 12; i++) {
      const tail = `TAIL_MARKER_${String(i).padStart(2, "0")}`;
      const body = `${query} rule #${i} ` + `clause_${i}_padding_`.repeat(45) + tail;
      const mem = await createApprovedMemory({
        roomId: ROOM_A,
        actor: BUILDER,
        topic: `${query}_topic_${String(i).padStart(2, "0")}`,
        content: body,
        scope: { kind: "room", id: ROOM_A },
      });
      createdVersions.push(mem.version);
    }
    // Add verbose room messages so unified wire budget forces trimming across groups
    for (let i = 0; i < 10; i++) {
      await rt.bus.send({
        conversationId: ROOM_A,
        senderId: "user",
        target: { kind: "participant", id: "user" },
        text: `${query} room message #${i} ` + "padding_msg_segment_".repeat(50),
        idempotencyKey: nextKey("memmsg"),
      });
    }

    const suppliesBefore = queryDb<{ version: string }>(
      "SELECT version FROM supplies WHERE actor=? AND via='memory_search'",
      BUILDER,
    ).length;
    expect(suppliesBefore).toBe(0);

    const page = await call("unified_search", { roomId: ROOM_A, query, ranked: false, limit: 12 }, BUILDER);
    expect(Buffer.byteLength(JSON.stringify(page), "utf8")).toBeLessThanOrEqual(14 * 1024);
    expect(page.groups.memories.length).toBeGreaterThan(0);
    expect(page.groups.memories.length).toBeLessThan(12);

    // Every returned memory must be completely intact (NEVER truncated mid-body!)
    for (const m of page.groups.memories) {
      expect(m.content).toMatch(/TAIL_MARKER_\d{2}$/);
    }

    // SQLite supplies table MUST record ONLY the actually-returned memory versions
    const suppliedRows = queryDb<{ version: string }>(
      "SELECT version FROM supplies WHERE actor=? AND via='memory_search'",
      BUILDER,
    );
    const returnedVersions = page.groups.memories.map((m: any) => m.version);
    expect(suppliedRows.map((r) => r.version).sort()).toEqual([...returnedVersions].sort());

    // Continue via keelbay_memory_search using coverage.memories.nextCursor — 0 skips, 0 duplicates
    expect(page.coverage.memories.truncated).toBe(true);
    expect(page.coverage.memories.nextCursor).toBeTruthy();
    const collected = [...returnedVersions];
    let cursor: string | null = page.coverage.memories.nextCursor;
    let guard = 0;
    while (cursor && guard++ < 20) {
      expect(cursor).not.toMatch(/\.0$/);
      const next = await call("memory_search", { roomId: ROOM_A, query, ranked: false, cursor }, BUILDER);
      for (const e of next.entries) collected.push(e.version);
      cursor = next.nextCursor;
    }
    expect(collected).toHaveLength(12);
    expect(new Set(collected)).toEqual(new Set(createdVersions));
  });

  it("aborts with 0 search_excerpts, 0 work.history links, 0 supplies, 0 derivations on cancel/turn-consent abort and drops async-revoked grants", async () => {
    const query = "quarterly async abort policy audit";
    rt.bus.recordNativeRead(LEAD, "test", {
      source: "local history",
      cursor: 2,
      observations: [
        { nativeEventId: "ab1", kind: "input", nativeTime: new Date(Date.now() - 5000).toISOString(), text: `${query} first grant` },
        { nativeEventId: "ab2", kind: "input", nativeTime: new Date(Date.now() - 4000).toISOString(), text: `${query} second grant` },
      ],
    });
    const found = await call("search", { source: LEAD, query, ranked: false });
    const grants: string[] = [];
    for (const row of found.matches) {
      const sel = { source: LEAD, recipient: BUILDER, objective: "async check", refs: [row.ref] };
      const preview = await call("context_preview", sel);
      const g = await call("context_grant", { selection: sel, preview: preview.preview, idempotencyKey: nextKey("ag") });
      grants.push(g.id);
    }
    await createApprovedMemory({
      roomId: ROOM_A,
      actor: BUILDER,
      topic: `${query} memory`,
      content: `${query} approved memory detail`,
      scope: { kind: "room", id: ROOM_A },
    });
    const activeWork = await startWork(BUILDER, ROOM_A, { objective: `${query} in-flight work` });

    // Install a controlled async SemanticChannels mock so we can trigger abort/revocation mid-flight
    let releaseGate!: () => void;
    let enteredGate!: () => void;
    const armGate = () => {
      const entered = new Promise<void>((r) => {
        enteredGate = r;
      });
      const gate = new Promise<void>((r) => {
        releaseGate = r;
      });
      const fakeChannels: SemanticChannels = {
        revision: "test-async-sem-v1",
        vectors: async (_q, docs) => {
          enteredGate();
          await gate;
          return docs.map(() => 0.8);
        },
        rerank: async (_q, docs) => docs.map(() => 0.8),
      };
      (rt.modules as any).services.set("semantic", fakeChannels);
      return { entered };
    };

    // Case A: Turn-consent change / recheck abort while awaiting async branch -> 0 side effects!
    const { entered: enteredA } = armGate();
    let consentValid = true;
    const abortedPromise = call(
      "unified_search",
      { query, ranked: true, limit: 6 },
      BUILDER,
      {
        recheck: () => {
          if (!consentValid) throw new Error("turn_consent_changed");
        },
      },
    );
    await enteredA;
    consentValid = false;
    releaseGate();
    await expect(abortedPromise).rejects.toThrow("turn_consent_changed");

    for (const gid of grants) {
      expect(rt.store.reads.handoff(gid, BUILDER, 1)?.excerpts ?? 0).toBe(0);
    }
    expect(rt.store.provenance.parents("history:" + activeWork.attemptId)).toEqual([]);
    expect(queryDb("SELECT * FROM supplies WHERE actor=?", BUILDER)).toHaveLength(0);
    expect(queryDb("SELECT * FROM derivations WHERE version LIKE 'actor:%'")).toHaveLength(0);

    // Case B: Revoke grant[0] while sibling branch awaits -> grant[0] NOT returned, 0 excerpts/links for grant[0], grant[1] succeeds!
    const { entered: enteredB } = armGate();
    const revokePromise = call("unified_search", { query, ranked: true, limit: 6 }, BUILDER);
    await enteredB;
    await call("context_revoke", { grantId: grants[0] });
    releaseGate();
    const afterRevoke = await revokePromise;
    const returnedGrants = new Set<string>(afterRevoke.groups.messages.map((m: any) => m.ref.split(".")[1]));
    expect(returnedGrants.has(grants[0]!)).toBe(false);
    expect(rt.store.reads.handoff(grants[0]!, BUILDER, 1)?.excerpts ?? 0).toBe(0);
    expect(rt.store.provenance.parents("history:" + activeWork.attemptId)).not.toContain("grant:" + grants[0]);
  });
});

describe("Strict per-group scope & work-results filtering/cursor", () => {
  it("enforces roomId, workId, projectId intersection, inapplicable messages/attachments under workId, and contradictory filters returning 0 hits", async () => {
    const query = "LEDGER9341";
    const workA = await createApprovedWork(`${query} in Room A`, ROOM_A, `Obj A ${query}`);
    const workB = await createApprovedWork(`${query} in Room B`, ROOM_B, `Obj B ${query}`);
    await rt.bus.send({
      conversationId: ROOM_A,
      senderId: "user",
      target: { kind: "participant", id: "user" },
      text: `${query} chat in room A`,
      idempotencyKey: nextKey("msgA"),
    });
    await rt.bus.send({
      conversationId: ROOM_B,
      senderId: "user",
      target: { kind: "participant", id: "user" },
      text: `${query} chat in room B`,
      idempotencyKey: nextKey("msgB"),
    });
    const fileA = storeArtifact(rt, { conversationId: ROOM_A, name: "a.csv", content: Buffer.from(query), mime: "text/csv" });
    const fileB = storeArtifact(rt, { conversationId: ROOM_B, name: "b.csv", content: Buffer.from(query), mime: "text/csv" });
    await rt.bus.send({
      conversationId: ROOM_A,
      senderId: "user",
      target: { kind: "participant", id: "user" },
      text: "file in A",
      artifactIds: [fileA.id],
      idempotencyKey: nextKey("fileA"),
    });
    await rt.bus.send({
      conversationId: ROOM_B,
      senderId: "user",
      target: { kind: "participant", id: "user" },
      text: "file in B",
      artifactIds: [fileB.id],
      idempotencyKey: nextKey("fileB"),
    });
    const projA = await call("project_set", { title: "Proj A", sources: [ROOM_A] });
    const projB = await call("project_set", { title: "Proj B", sources: [ROOM_B] });

    // Session-scoped memory should be excluded when roomId or projectId is set
    await createApprovedMemory({
      roomId: ROOM_A,
      actor: BUILDER,
      topic: `${query} session mem`,
      content: `${query} session-only note`,
      scope: { kind: "session", id: BUILDER },
    });

    // 1. roomId: ROOM_A -> zero Room B / Work B leaks across all groups
    const byRoomA = await call("unified_search", { query, roomId: ROOM_A, ranked: false });
    expect(byRoomA.groups.messages.every((m: any) => m.source === ROOM_A)).toBe(true);
    expect(byRoomA.groups.attachments.every((a: any) => a.source === ROOM_A)).toBe(true);
    expect(byRoomA.groups.episodes.map((e: any) => e.roomId)).toEqual([ROOM_A]);
    expect(byRoomA.groups.results.map((r: any) => r.roomId)).toEqual([ROOM_A]);
    expect(byRoomA.groups.memories).toHaveLength(0); // session-only excluded!

    // 2. Strict workId: workA -> messages & attachments marked inapplicable (0 hits, never leaks room chats!), episodes & results strictly workA
    const byWorkA = await call("unified_search", { query, workId: workA.workId, ranked: false });
    expect(byWorkA.groups.messages).toEqual([]);
    expect(byWorkA.coverage.messages).toMatchObject({ status: "inapplicable", reason: "work_scope_not_applicable", complete: false });
    expect(byWorkA.groups.attachments).toEqual([]);
    expect(byWorkA.coverage.attachments).toMatchObject({ status: "inapplicable", reason: "work_scope_not_applicable", complete: false });
    expect(byWorkA.groups.episodes.map((e: any) => e.workId)).toEqual([workA.workId]);
    expect(byWorkA.groups.results.map((r: any) => r.workId)).toEqual([workA.workId]);

    // 3. Unpinned work in project room IS included under projectId (aligned between episodes & results)
    const byProjA = await call("unified_search", { query, projectId: projA.id, ranked: false });
    expect(byProjA.groups.episodes.map((e: any) => e.workId)).toEqual([workA.workId]);
    expect(byProjA.groups.results.map((r: any) => r.workId)).toEqual([workA.workId]);
    expect(byProjA.groups.memories).toHaveLength(0);

    // 4. Contradictory filters MUST return 0 hits across ALL groups (never fall back to global!)
    for (const badFilter of [
      { roomId: ROOM_B, projectId: projA.id },
      { workId: workA.workId, roomId: ROOM_B },
      { workId: workA.workId, projectId: projB.id },
    ]) {
      const empty = await call("unified_search", { query, ranked: false, ...badFilter });
      expect(empty.groups.messages).toEqual([]);
      expect(empty.groups.attachments).toEqual([]);
      expect(empty.groups.memories).toEqual([]);
      expect(empty.groups.episodes).toEqual([]);
      expect(empty.groups.results).toEqual([]);
    }

    // 5. work_results directly supports roomId, workId, limit with pre-slice filtering & cursor stability
    const roomAWorkIds = new Set<string>([workA.workId]);
    for (let i = 0; i < 4; i++) {
      roomAWorkIds.add((await createApprovedWork(`${query} extra A ${i}`, ROOM_A)).workId);
      await createApprovedWork(`${query} extra B ${i}`, ROOM_B);
    }
    const collectedA: string[] = [];
    let cursor: string | null = null;
    let pageCount = 0;
    do {
      const page = await call("work_results", {
        collection: "accepted",
        field: "content",
        query,
        roomId: ROOM_A,
        limit: 2,
        ranked: false,
        ...(cursor ? { cursor } : {}),
      });
      expect(page.results.length).toBeLessThanOrEqual(2);
      for (const r of page.results) {
        expect(r.roomId).toBe(ROOM_A);
        collectedA.push(r.workId);
      }
      cursor = page.nextCursor;
      pageCount++;
    } while (cursor && pageCount < 10);
    expect(collectedA).toHaveLength(5);
    expect(new Set(collectedA)).toEqual(roomAWorkIds);

    const singleWork = await call("work_results", {
      collection: "accepted",
      field: "content",
      query,
      workId: workB.workId,
      ranked: false,
    });
    expect(singleWork.results.map((r: any) => r.workId)).toEqual([workB.workId]);

    // 6. Agent calling unified_search with { workId }, { roomId, projectId }, or work-bound turn (origin.assignment)
    // MUST NOT crash with 422/403 — cleanly marks inapplicable/unavailable group while serving valid groups!
    const agentWorkOnly = await call("unified_search", { query, workId: workA.workId, ranked: false }, BUILDER);
    expect(agentWorkOnly.groups.episodes.map((e: any) => e.workId)).toEqual([workA.workId]);
    expect(agentWorkOnly.coverage.messages.status).toBe("inapplicable");
    expect(["inapplicable", "unavailable"]).toContain(agentWorkOnly.coverage.memories.status);

    const agentRoomAndProj = await call("unified_search", { query, roomId: ROOM_A, projectId: projA.id, ranked: false }, BUILDER);
    expect(agentRoomAndProj.coverage.memories.status).toBe("unavailable");
    expect(new Set(agentRoomAndProj.groups.episodes.map((e: any) => e.workId))).toEqual(roomAWorkIds);

    const activeTask = await startWork(BUILDER, ROOM_A, { objective: "Bound turn test" });
    const dispatchDeliv = rt.bus.deliveries.find((d) => d.messageId === "msg_module_" + activeTask.attemptId);
    expect(dispatchDeliv?.submissionId).toBeTruthy();
    const boundTurn: TurnOrigin = {
      id: dispatchDeliv!.submissionId!,
      messageId: dispatchDeliv!.messageId,
      assignment: activeTask.attemptId,
    };
    const agentBoundTurn = await call("unified_search", { query, roomId: ROOM_A, ranked: false }, BUILDER, { origin: boundTurn });
    expect(agentBoundTurn.coverage.memories).toMatchObject({ status: "unavailable", reason: "turn_assignment_required" });
    expect(agentBoundTurn.groups.messages.length).toBeGreaterThan(0);
    expect(agentBoundTurn.groups.episodes.length).toBeGreaterThan(0);

    // Agent passing matching { workId, attemptId } on a work-bound turn gets live memories cleanly while messages/attachments stay inapplicable!
    await createApprovedMemory({
      roomId: ROOM_A,
      actor: BUILDER,
      topic: `${query} room rule`,
      content: `${query} room-scoped approved rule`,
      scope: { kind: "room", id: ROOM_A },
    });
    const agentBoundWithWork = await call(
      "unified_search",
      { query, workId: activeTask.workId, attemptId: activeTask.attemptId, ranked: false },
      BUILDER,
      { origin: boundTurn },
    );
    expect(agentBoundWithWork.coverage.messages.status).toBe("inapplicable");
    expect(agentBoundWithWork.coverage.attachments.status).toBe("inapplicable");
    expect(agentBoundWithWork.coverage.memories.status).toBe("ok");
    expect(agentBoundWithWork.groups.memories).toHaveLength(1);
  });
});

describe("Attachment filename + content search in unified search", () => {
  it("discovers room CSV attachments by both filename and content with version & readable locator, respects inlineOnly, DM, handoff, reader & unsupported boundaries", async () => {
    const csv = storeArtifact(rt, {
      conversationId: ROOM_A,
      name: "custodyNote014.csv",
      content: Buffer.from("item,tag\n3,ORCHIDMARK729\n"),
      mime: "text/csv",
    });
    const pdf = storeArtifact(rt, {
      conversationId: ROOM_A,
      name: "opaque.pdf",
      content: Buffer.from("%PDF-1.4 ORCHIDMARK729"),
      mime: "application/pdf",
    });
    await rt.bus.send({
      conversationId: ROOM_A,
      senderId: "user",
      target: { kind: "participant", id: "user" },
      text: "ordinary caption",
      artifactIds: [csv.id, pdf.id],
      idempotencyKey: nextKey("attpost"),
    });
    // DM attachment must NOT appear in attachment search
    rt.bus.ensureDirectConversation(BUILDER);
    const dmFile = storeArtifact(rt, {
      conversationId: "dm_" + BUILDER,
      name: "custodyNote014.csv",
      content: Buffer.from("ORCHIDMARK729"),
      mime: "text/csv",
    });
    await rt.bus.send({
      conversationId: "dm_" + BUILDER,
      senderId: "user",
      target: { kind: "participant", id: "p_builder" },
      text: "dm file",
      artifactIds: [dmFile.id],
      idempotencyKey: nextKey("dmfile"),
    });

    const readsBefore = queryDb<{ n: number }>("SELECT count(*) AS n FROM read_receipts")[0]!.n;

    // 1. Discover by filename
    const byName = await call("unified_search", { query: "custodyNote014.csv", roomId: ROOM_A, ranked: false }, BUILDER);
    expect(byName.groups.attachments).toHaveLength(1);
    expect(byName.groups.attachments[0]).toMatchObject({
      source: ROOM_A,
      attachmentOffset: 0,
      attachment: { name: "custodyNote014.csv", version: csv.version },
      matchedIn: ["name"],
    });
    expect(JSON.stringify(byName)).not.toMatch(/storageKey|artifactId/);

    // 2. Discover by file content + verify PDF unsupported gap reported cleanly
    const byText = await call("unified_search", { query: "ORCHIDMARK729", roomId: ROOM_A, ranked: false }, BUILDER);
    expect(byText.groups.attachments).toHaveLength(1);
    expect(byText.groups.attachments[0]).toMatchObject({
      source: ROOM_A,
      attachmentOffset: 0,
      attachment: { name: "custodyNote014.csv", version: csv.version },
      matchedIn: ["content"],
    });
    expect(byText.coverage.attachments.content.scan?.unsupported).toBeGreaterThanOrEqual(1);
    expect(byText.coverage.attachments.content.gaps).toBe(true);
    expect(byText.coverage.attachments.content.complete).toBe(false);
    expect(JSON.stringify(byText)).not.toMatch(/storageKey|artifactId/);

    // Zero read_receipts created by search; locator verifiable via keelbay_read
    expect(queryDb<{ n: number }>("SELECT count(*) AS n FROM read_receipts")[0]!.n).toBe(readsBefore);
    const meta = await call(
      "read",
      { ref: byText.groups.attachments[0].ref, attachmentOffset: byText.groups.attachments[0].attachmentOffset, attachmentLimit: 1 },
      BUILDER,
    );
    expect(meta.attachments).toMatchObject([{ artifactId: csv.id, name: "custodyNote014.csv", version: csv.version }]);

    // 3. Restricted inlineOnly turn (permitsFileAccess(origin.allowed) === false):
    // filename works, content is DENIED with ZERO file-content leak!
    const inlineAllowed = rt.modules.readTools(BUILDER);
    const inlineOrigin: TurnOrigin = { id: "turn_inline_1", allowed: inlineAllowed };
    const inlineName = await call(
      "unified_search",
      { query: "custodyNote014.csv", roomId: ROOM_A, ranked: false },
      BUILDER,
      { origin: inlineOrigin },
    );
    expect(inlineName.groups.attachments).toHaveLength(1);
    expect(inlineName.coverage.attachments.content).toMatchObject({ status: "unavailable", reason: "file_access_denied" });

    const inlineContent = await call(
      "unified_search",
      { query: "ORCHIDMARK729", roomId: ROOM_A, ranked: false },
      BUILDER,
      { origin: inlineOrigin },
    );
    expect(inlineContent.groups.attachments).toEqual([]);
    expect(inlineContent.coverage.attachments.content).toMatchObject({ status: "unavailable", reason: "file_access_denied" });

    // 4. Handoff grant from non-member room & paired read-only reader NEVER expose attachments
    rt.bus.createRoom({ id: "room_private", title: "Private", createdBy: "user" });
    const privCsv = storeArtifact(rt, {
      conversationId: "room_private",
      name: "secret014.csv",
      content: Buffer.from("PRIVATEMARK729"),
      mime: "text/csv",
    });
    await rt.bus.send({
      conversationId: "room_private",
      senderId: "user",
      target: { kind: "participant", id: "user" },
      text: "private post PRIVATEMARK729",
      artifactIds: [privCsv.id],
      idempotencyKey: nextKey("privpost"),
    });
    const privHit = (await call("search", { roomId: "room_private", query: "PRIVATEMARK729", forHandoff: true, ranked: false })).matches[0];
    const handoffSel = { source: "room_private", recipient: BUILDER, objective: "text only", refs: [privHit.ref] };
    const handoffPrev = await call("context_preview", handoffSel);
    await call("context_grant", { selection: handoffSel, preview: handoffPrev.preview, idempotencyKey: nextKey("hpriv") });
    const afterHandoff = await call("unified_search", { query: "PRIVATEMARK729", ranked: false }, BUILDER);
    expect(afterHandoff.groups.messages).toHaveLength(1);
    expect(afterHandoff.groups.attachments).toEqual([]);

    const pairedReader = { id: "paired_reader_1", mayResume: true };
    const asReader = await call("unified_search", { query: "ORCHIDMARK729", roomId: ROOM_A, ranked: false }, BUILDER, {
      reader: pairedReader,
    });
    expect(asReader.groups.attachments).toEqual([]);
    expect(asReader.coverage.attachments.status).toBe("unavailable");
  });
});

describe("Per-group coverage / truncation / lossless prefix-aligned continuation", () => {
  it("reports explicit uniform GroupCoverage on all 5 groups and continues losslessly across messages, attachments, episodes & results (literal + ranked + budget-clipped)", async () => {
    const query = "QLIMIT7205";
    const expectedWorkIds = new Set<string>();
    const expectedMsgIds = new Set<string>();
    const expectedAttFiles = new Set<string>();

    for (let i = 0; i < 7; i++) {
      const w = await createApprovedWork(`${query} result body #${i} ` + "detail_result_chunk_".repeat(30), ROOM_A, `Approved task ${i}`);
      expectedWorkIds.add(w.workId);
      const sent = await rt.bus.send({
        conversationId: ROOM_A,
        senderId: "user",
        target: { kind: "participant", id: "user" },
        text: `${query} msg #${i} ` + "detail_msg_chunk_".repeat(30),
        idempotencyKey: nextKey("qlmsg"),
      });
      expectedMsgIds.add(sent.message.id);
      const fname = `ql_${i}.csv`;
      const f = storeArtifact(rt, {
        conversationId: ROOM_A,
        name: fname,
        content: Buffer.from(`col\n${query} file_row_${i}\n` + "csv_pad_".repeat(25)),
        mime: "text/csv",
      });
      expectedAttFiles.add(fname);
      await rt.bus.send({
        conversationId: ROOM_A,
        senderId: "user",
        target: { kind: "participant", id: "user" },
        text: `attachment container ${i}`,
        artifactIds: [f.id],
        idempotencyKey: nextKey("qlatt"),
      });
    }

    // 1. Default limit=6 literal unified search
    const page1 = await call("unified_search", { roomId: ROOM_A, query, ranked: false });
    expect(Buffer.byteLength(JSON.stringify(page1), "utf8")).toBeLessThanOrEqual(14 * 1024);

    // Every one of the 5 groups MUST have explicit uniform coverage metadata
    for (const grp of ["messages", "attachments", "memories", "episodes", "results"] as const) {
      expect(page1.coverage[grp]).toMatchObject({
        status: expect.any(String),
        complete: expect.any(Boolean),
        truncated: expect.any(Boolean),
      });
      expect("nextCursor" in page1.coverage[grp]).toBe(true);
    }
    expect(page1.coverage.messages.truncated).toBe(true);
    expect(page1.coverage.messages.complete).toBe(false);
    expect(page1.coverage.messages.nextCursor).toBeTruthy();
    expect(page1.coverage.results.truncated).toBe(true);
    expect(page1.coverage.results.complete).toBe(false);
    expect(page1.coverage.results.nextCursor).toBeTruthy();
    expect(page1.coverage.episodes.truncated).toBe(true);
    expect(page1.coverage.episodes.complete).toBe(false);
    expect(page1.coverage.episodes.nextCursor).toBeTruthy();
    expect(page1.coverage.attachments.content.truncated).toBe(true);
    expect(page1.coverage.attachments.content.nextCursor).toBeTruthy();

    // Continue messages -> all 7, 0 skips, 0 duplicates, never .0 cursor
    const msgIds: string[] = page1.groups.messages.map((m: any) => m.messageId);
    let mCur: string | null = page1.coverage.messages.nextCursor;
    while (mCur) {
      expect(mCur).not.toMatch(/\.0$/);
      const next = await call("search", { roomId: ROOM_A, query, ranked: false, cursor: mCur });
      for (const m of next.matches) msgIds.push(m.messageId);
      mCur = next.nextCursor;
    }
    expect(msgIds).toHaveLength(7);
    expect(new Set(msgIds)).toEqual(expectedMsgIds);

    // Continue attachments (content) -> all 7, 0 skips, 0 duplicates
    const attNames: string[] = page1.groups.attachments.map((a: any) => a.attachment.name);
    let aCur: string | null = page1.coverage.attachments.content.nextCursor;
    while (aCur) {
      expect(aCur).not.toMatch(/\.0$/);
      const next = await call("search", { roomId: ROOM_A, query, field: "attachmentText", ranked: false, cursor: aCur });
      for (const m of next.matches) attNames.push(m.attachment.name);
      aCur = next.nextCursor;
    }
    expect(attNames).toHaveLength(7);
    expect(new Set(attNames)).toEqual(expectedAttFiles);

    // Continue episodes -> all 7, 0 skips, 0 duplicates
    const epWorkIds: string[] = page1.groups.episodes.filter((e: any) => e.kind === "work").map((e: any) => e.workId);
    let eCur: string | null = page1.coverage.episodes.nextCursor;
    while (eCur) {
      expect(eCur).not.toMatch(/\.0$/);
      const next = await call("work_episodes", { roomId: ROOM_A, query, ranked: false, cursor: eCur });
      for (const e of next.episodes) if (e.kind === "work") epWorkIds.push(e.workId);
      eCur = next.nextCursor;
    }
    expect(epWorkIds).toHaveLength(7);
    expect(new Set(epWorkIds)).toEqual(expectedWorkIds);

    // Continue results -> all 7, 0 skips, 0 duplicates
    const resWorkIds: string[] = page1.groups.results.map((r: any) => r.workId);
    let rCur: string | null = page1.coverage.results.nextCursor;
    while (rCur) {
      expect(rCur).not.toMatch(/\.0$/);
      const next = await call("work_results", {
        collection: "deliverables",
        field: "content",
        roomId: ROOM_A,
        query,
        ranked: false,
        cursor: rCur,
      });
      for (const r of next.results) resWorkIds.push(r.workId);
      rCur = next.nextCursor;
    }
    expect(resWorkIds).toHaveLength(7);
    expect(new Set(resWorkIds)).toEqual(expectedWorkIds);

    // 2. Ranked unified search WITH multi-window + wire-budget clipping (10 results, limit=6) -> lossless 5-part continuation!
    for (let i = 7; i < 10; i++) {
      const w = await createApprovedWork(`${query} result body #${i} ` + "detail_result_chunk_".repeat(30), ROOM_A, `Approved task ${i}`);
      expectedWorkIds.add(w.workId);
    }
    const rankedPage = await call("unified_search", { roomId: ROOM_A, query, ranked: true, limit: 6 });
    expect(Buffer.byteLength(JSON.stringify(rankedPage), "utf8")).toBeLessThanOrEqual(14 * 1024);

    // Ranked results continuation across mid-window budget trim + next window transition (all 10, 0 skips, 0 dupes)
    const rankedResIds: string[] = rankedPage.groups.results.map((r: any) => r.workId);
    let rrCur: string | null = rankedPage.coverage.results.nextCursor;
    if (rankedResIds.length === 0) {
      const full = await call("work_results", { collection: "deliverables", field: "content", roomId: ROOM_A, query, ranked: true });
      for (const r of full.results) rankedResIds.push(r.workId);
    } else {
      expect(rrCur).toBeTruthy();
      while (rrCur) {
        expect(rrCur).not.toMatch(/\.0$/);
        const next = await call("work_results", {
          collection: "deliverables",
          field: "content",
          roomId: ROOM_A,
          query,
          ranked: true,
          cursor: rrCur,
        });
        for (const r of next.results) rankedResIds.push(r.workId);
        rrCur = next.nextCursor;
      }
    }
    expect(rankedResIds).toHaveLength(10);
    expect(new Set(rankedResIds)).toEqual(expectedWorkIds);

    // Ranked attachment content continuation (all 7, 0 skips, 0 dupes)
    const rankedAttNames: string[] = rankedPage.groups.attachments.map((a: any) => a.attachment.name);
    let raCur: string | null = rankedPage.coverage.attachments.content.nextCursor;
    if (rankedAttNames.length === 0) {
      const full = await call("search", { roomId: ROOM_A, query, field: "attachmentText", ranked: true });
      for (const m of full.matches) rankedAttNames.push(m.attachment.name);
    } else {
      while (raCur) {
        expect(raCur).not.toMatch(/\.0$/);
        const next = await call("search", { roomId: ROOM_A, query, field: "attachmentText", ranked: true, cursor: raCur });
        for (const m of next.matches) rankedAttNames.push(m.attachment.name);
        raCur = next.nextCursor;
      }
    }
    expect(rankedAttNames).toHaveLength(7);
    expect(new Set(rankedAttNames)).toEqual(expectedAttFiles);

    // Ranked messages continuation (all 7, 0 skips, 0 dupes)
    const rankedMsgIds: string[] = rankedPage.groups.messages.map((m: any) => m.messageId);
    let rmCur: string | null = rankedPage.coverage.messages.nextCursor;
    while (rmCur) {
      expect(rmCur).not.toMatch(/\.0$/);
      const next = await call("search", { roomId: ROOM_A, query, ranked: true, cursor: rmCur });
      for (const m of next.matches) rankedMsgIds.push(m.messageId);
      rmCur = next.nextCursor;
    }
    expect(rankedMsgIds).toHaveLength(7);
    expect(new Set(rankedMsgIds)).toEqual(expectedMsgIds);

    // Ranked episodes continuation (all 10, 0 skips, 0 dupes)
    const rankedEpIds: string[] = rankedPage.groups.episodes.filter((e: any) => e.kind === "work").map((e: any) => e.workId);
    let reCur: string | null = rankedPage.coverage.episodes.nextCursor;
    while (reCur) {
      expect(reCur).not.toMatch(/\.0$/);
      const next = await call("work_episodes", { roomId: ROOM_A, query, ranked: true, cursor: reCur });
      for (const e of next.episodes) if (e.kind === "work") rankedEpIds.push(e.workId);
      reCur = next.nextCursor;
    }
    expect(rankedEpIds).toHaveLength(10);
    expect(new Set(rankedEpIds)).toEqual(expectedWorkIds);
  });
});

describe("Current delivered results in work_results & unified_search + HTTP/MCP + restart", () => {
  it("exposes live delivered results in delivered/deliverables/unified_search without fabricating acceptanceId, excludes non-delivered/invalidated/reworked/cancelled/paused, flips to accepted on accept, and survives restart", async () => {
    const query = "DELIVTOKEN618";

    // 1. Valid whole-work delivered result
    const deliv = await createDeliveredWork(`${query} valid auto delivery`, ROOM_A, "Valid delivered work");
    expect(deliv.state).toBe("delivered");
    expect(deliv.deliveryId).toMatch(/^deliv_/);
    const delivItemRef = deliv.steps[0].attempt.items[0].ref;

    // 2. Partial step-only submission (2-step plan, only step 1 submitted) -> MUST NOT appear as delivered
    const plan = await call(
      "plan_set",
      {
        roomId: ROOM_A,
        objective: "Partial 2-step work",
        autoDispatch: false,
        completionPolicy: "delivery",
        steps: [
          { id: "s1", assignee: BUILDER, title: "Draft", effect: "local", produces: ["draft"] },
          { id: "s2", assignee: REVIEWER, title: "Final", effect: "local", produces: ["final"], inputs: [{ stepId: "s1", item: "draft" }] },
        ],
        idempotencyKey: nextKey("plan"),
      },
      LEAD,
    );
    const d1 = await call("work_dispatch", { workId: plan.workId, stepId: "s1", expectedRevision: 1, idempotencyKey: nextKey("dp1") }, LEAD);
    await submitWork({ workId: plan.workId, attemptId: d1.attemptId }, BUILDER, `${query} partial step only`, [], "draft");

    // 3. Reworked work (old attempt replaced by new attempt) -> old attempt/deliveryId MUST NOT appear
    const reworked = await createDeliveredWork(`${query} old reworked attempt`, ROOM_A, "Reworked work");
    const oldDeliveryId = reworked.deliveryId;
    const oldAttemptId = reworked.attemptId;
    const oldRef = reworked.steps[0].attempt.items[0].ref;
    const retry = await call("work_dispatch", {
      workId: reworked.workId,
      stepId: "s1",
      expectedRevision: 1,
      retryOf: oldAttemptId,
      reason: "rework needed",
      idempotencyKey: nextKey("retry"),
    });
    // While rework is in flight, reworked work has NO live delivered result!

    // 4. Cancelled work -> MUST NOT appear as delivered
    const cancelled = await createDeliveredWork(`${query} cancelled delivery`, ROOM_A, "Cancelled work");
    await call("work_control", { workId: cancelled.workId, expectedRevision: cancelled.revision, action: "cancel", reason: "no longer needed", idempotencyKey: nextKey("can") });

    // 5. Paused work -> MUST NOT appear as delivered
    const paused = await createDeliveredWork(`${query} paused delivery`, ROOM_A, "Paused work");
    await call("work_control", { workId: paused.workId, expectedRevision: paused.revision, action: "pause", reason: "hold", idempotencyKey: nextKey("pau") });

    // 6. Invalidated delivery (source message revised after delivery) -> MUST NOT appear as delivered
    const srcMsg = await rt.bus.send({
      conversationId: ROOM_A,
      senderId: "user",
      target: { kind: "participant", id: "p_builder" },
      text: "original input spec",
      idempotencyKey: nextKey("invsrc"),
    });
    const invWork = await startWork(BUILDER, ROOM_A, {
      objective: "Invalidated delivery work",
      completionPolicy: "delivery",
      inputs: [{ messageId: srcMsg.message.id, revision: 1 }],
    });
    const invView = await call("work_get", { workId: invWork.workId }, BUILDER);
    await submitWork(invWork, BUILDER, `${query} invalidated delivery`, [invView.steps[0].attempt.inputs[0].ref]);
    const invBeforeRev = await call("work_get", { workId: invWork.workId });
    expect(invBeforeRev.state).toBe("delivered");
    const invDeliveryId = invBeforeRev.deliveryId;
    const invRef = invBeforeRev.steps[0].attempt.items[0].ref;
    await rt.bus.reviseMessage({ messageId: srcMsg.message.id, actorId: "user", text: "revised input spec" });

    // Verify work_results({ collection: "delivered" }), deliverables, and unified_search.groups.results
    for (const collection of ["delivered", "deliverables"] as const) {
      const res = await call("work_results", { collection, field: "content", query, ranked: false });
      expect(res.results).toHaveLength(1);
      expect(res.results[0]).toMatchObject({
        workId: deliv.workId,
        status: "delivered",
        deliveryId: deliv.deliveryId,
        attemptId: deliv.attemptId,
        ref: delivItemRef,
      });
      expect(res.results[0].acceptanceId).toBeUndefined();
      expect(res.results[0].releaseId).toBeUndefined();
    }

    const unifiedBefore = await call("unified_search", { roomId: ROOM_A, query, ranked: false });
    expect(unifiedBefore.groups.results).toHaveLength(1);
    expect(unifiedBefore.groups.results[0]).toMatchObject({
      workId: deliv.workId,
      status: "delivered",
      deliveryId: deliv.deliveryId,
    });
    expect(unifiedBefore.groups.results[0].acceptanceId).toBeUndefined();

    // Strictly excluded from default "shared", "accepted", and LearningAdmission
    expect((await call("work_results", {})).results.some((r: any) => r.workId === deliv.workId)).toBe(false);
    expect((await call("work_results", { collection: "accepted", field: "content", query, ranked: false })).results).toEqual([]);
    const reg = rt.modules.service<Registry>("learning")!;
    const workSvc = rt.modules.service<WorkService>("work")!;
    expect(reg.admission.checkWork(workSvc.get(deliv.workId)!, "protection", { mode: "auto" }).allowed).toBe(false);
    expect(reg.admission.checkWork(workSvc.get(deliv.workId)!, "real_calibration", { mode: "auto" }).allowed).toBe(false);

    // resultWatch stamps track live deliveryId and null out stale/invalidated ones
    expect(
      workSvc.results.stamps({
        items: [
          { workId: deliv.workId, deliveryId: deliv.deliveryId },
          { workId: reworked.workId, deliveryId: oldDeliveryId },
          { workId: invWork.workId, deliveryId: invDeliveryId },
        ],
      }),
    ).toEqual([deliv.deliveryId, null, null]);

    // Owner opens valid delivered result via deliveryId; stale reworked/invalidated/cancelled deliveryIds fail 404 delivery_unavailable
    const opened = await call("work_open", {
      workId: deliv.workId,
      attemptId: deliv.attemptId,
      ref: delivItemRef,
      deliveryId: deliv.deliveryId,
      format: "text",
    });
    expect(opened.text).toContain(query);
    await expect(
      call("work_open", { workId: reworked.workId, attemptId: oldAttemptId, ref: oldRef, deliveryId: oldDeliveryId, format: "text" }),
    ).rejects.toMatchObject({ status: 404, message: "delivery_unavailable" });
    await expect(
      call("work_open", { workId: invWork.workId, attemptId: invWork.attemptId, ref: invRef, deliveryId: invDeliveryId, format: "text" }),
    ).rejects.toMatchObject({ status: 404, message: "delivery_unavailable" });

    // Restart durability: valid delivery survives restart; stale deliveryIds still reject 404 delivery_unavailable
    await restartRuntime();
    const afterRestart = await call("unified_search", { roomId: ROOM_A, query, ranked: false });
    expect(afterRestart.groups.results).toHaveLength(1);
    expect(afterRestart.groups.results[0]).toMatchObject({ workId: deliv.workId, status: "delivered", deliveryId: deliv.deliveryId });
    expect(
      (
        await call("work_open", {
          workId: deliv.workId,
          attemptId: deliv.attemptId,
          ref: delivItemRef,
          deliveryId: deliv.deliveryId,
          format: "text",
        })
      ).text,
    ).toContain(query);
    await expect(
      call("work_open", { workId: reworked.workId, attemptId: oldAttemptId, ref: oldRef, deliveryId: oldDeliveryId, format: "text" }),
    ).rejects.toMatchObject({ status: 404, message: "delivery_unavailable" });

    // Once formally accepted, deliverables & unified_search deduplicate the revision and flip status -> "accepted" with real acceptanceId!
    const accepted = await acceptWork(deliv.workId);
    expect(accepted.acceptanceId).toBeTruthy();

    const delivOnlyAfter = await call("work_results", { collection: "delivered", field: "content", query, ranked: false });
    expect(delivOnlyAfter.results).toEqual([]);

    const deliverablesAfter = await call("work_results", { collection: "deliverables", field: "content", query, ranked: false });
    expect(deliverablesAfter.results).toHaveLength(1);
    expect(deliverablesAfter.results[0]).toMatchObject({
      workId: deliv.workId,
      status: "accepted",
      acceptanceId: accepted.acceptanceId,
    });
    expect(deliverablesAfter.results[0].deliveryId).toBeUndefined();

    const unifiedAfter = await call("unified_search", { roomId: ROOM_A, query, ranked: false });
    expect(unifiedAfter.groups.results).toHaveLength(1);
    expect(unifiedAfter.groups.results[0]).toMatchObject({
      workId: deliv.workId,
      status: "accepted",
      acceptanceId: accepted.acceptanceId,
    });
    expect(unifiedAfter.groups.results[0].deliveryId).toBeUndefined();

    // Finish rework submission -> new attempt gets new deliveryId and shows up cleanly
    await submitWork({ workId: reworked.workId, attemptId: retry.attemptId }, BUILDER, `${query} reworked v2`);
    const reworkedAfter = await call("work_results", { collection: "delivered", field: "content", query, ranked: false });
    expect(reworkedAfter.results).toHaveLength(1);
    expect(reworkedAfter.results[0].workId).toBe(reworked.workId);
    expect(reworkedAfter.results[0].deliveryId).not.toBe(oldDeliveryId);
  });

  it("real HTTP/MCP server endpoint serves unified_search and aborts with 0 receipts on premature client disconnect", async () => {
    const srvHome = mkdtempSync(join(tmpdir(), "keelbay-unified-retrieval-"));
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = srvHome;
    const started = await startServer(0, { seedDemo: true, native: () => [] });
    try {
      const { runtime, port } = started;
      const baseUrl = `http://127.0.0.1:${port}`;
      const ownerToken = readFileSync(ownerKeyPath(srvHome), "utf8").trim();
      const agentToken = readFileSync(credentialPath(srvHome, baseUrl, BUILDER)!, "utf8").trim();
      const query = "quarterly http disconnect audit";

      // Seed a delivered work + a room attachment + a handoff grant for BUILDER
      const w = (await runtime.modules.call("user", "keelbay_work_start", {
        roomId: ROOM_A,
        assignee: BUILDER,
        objective: `${query} HTTP work`,
        effect: "local",
        completionPolicy: "delivery",
        requiredItems: ["report"],
        idempotencyKey: "http-w1",
      })) as any;
      await runtime.modules.call(
        BUILDER,
        "keelbay_work_submit",
        { workId: w.workId, attemptId: w.attemptId, consumed: [], items: [{ name: "report", text: `${query} delivered` }], idempotencyKey: "http-s1" },
      );
      const csv = storeArtifact(runtime, {
        conversationId: ROOM_A,
        name: "http_probe.csv",
        content: Buffer.from(`id,val\n1,${query}`),
        mime: "text/csv",
      });
      await runtime.bus.send({
        conversationId: ROOM_A,
        senderId: "user",
        target: { kind: "participant", id: "user" },
        text: "http attachment post",
        artifactIds: [csv.id],
        idempotencyKey: "http-att",
      });

      // 1. Real owner HTTP call to /api/tools/keelbay_unified_search returns delivered result + attachment
      const ownerResp = await fetch(`http://127.0.0.1:${port}/api/tools/keelbay_unified_search`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({ roomId: ROOM_A, query, ranked: false }),
      });
      expect(ownerResp.status).toBe(200);
      const ownerJson = (await ownerResp.json()) as any;
      expect(ownerJson.groups.attachments).toHaveLength(1);
      expect(ownerJson.groups.results).toHaveLength(1);
      expect(ownerJson.groups.results[0].status).toBe("delivered");

      // 2. Premature HTTP disconnect on /api/agent/:session/tools/keelbay_unified_search aborts with 0 receipts!
      runtime.bus.recordNativeRead(LEAD, "test", {
        source: "local history",
        cursor: 1,
        observations: [{ nativeEventId: "h1", kind: "input", nativeTime: new Date().toISOString(), text: `${query} grant text` }],
      });
      const hit = ((await runtime.modules.call("user", "keelbay_search", { source: LEAD, query, ranked: false })) as any).matches[0];
      const sel = { source: LEAD, recipient: BUILDER, objective: "disconnect test", refs: [hit.ref] };
      const prev = (await runtime.modules.call("user", "keelbay_context_preview", sel)) as any;
      const grant = (await runtime.modules.call("user", "keelbay_context_grant", {
        selection: sel,
        preview: prev.preview,
        idempotencyKey: "http-g1",
      })) as any;

      let entered!: () => void;
      let release!: () => void;
      const enteredP = new Promise<void>((r) => {
        entered = r;
      });
      const gateP = new Promise<void>((r) => {
        release = r;
      });
      const srvReg = runtime.modules.service<Registry>("learning")!;
      await runtime.modules.call("user", "keelbay_learning_configure", {
        expectedRevision: srvReg.runtime.policy.revision,
        enabled: ["memory", "individual", "team"],
        autoCapture: false,
        semantic: true,
        dailySteps: 800,
        idleSeconds: 60,
        paused: false,
      });
      (runtime.modules as any).services.set("semantic", {
        revision: "http-disconnect-sem",
        vectors: async (_q, docs) => {
          entered();
          await gateP;
          return docs.map(() => 0.9);
        },
        rerank: async (_q, docs) => docs.map(() => 0.9),
      } satisfies SemanticChannels);

      const req = httpRequest({
        hostname: "127.0.0.1",
        port,
        path: `/api/agent/${BUILDER}/tools/keelbay_unified_search`,
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${agentToken}` },
      });
      req.on("error", () => {
        /* expected on destroy */
      });
      req.end(JSON.stringify({ query, ranked: true }));
      await enteredP;
      req.destroy();
      await new Promise((r) => setTimeout(r, 80));
      release();
      await new Promise((r) => setTimeout(r, 80));

      expect(runtime.store.reads.handoff(grant.id, BUILDER, 1)?.excerpts ?? 0).toBe(0);
    } finally {
      await new Promise<void>((resolve, reject) => started.server.close((e) => (e ? reject(e) : resolve())));
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
      rmSync(srvHome, { recursive: true, force: true });
    }
  });
});
