import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serializeWithMcpBudget } from "../../mcp/src/server.js";
import { storeArtifact } from "./artifacts.js";
import { createRuntime, seedDemoRoom, type DaemonRuntime } from "./runtime.js";
import type { Registry } from "./modules/learning/registry.js";

const ROOM_A = "room_dev";
const ROOM_B = "room_other";
const LEAD = "s_lead";
const BUILDER = "s_builder";
const REVIEWER = "s_reviewer";

let seq = 0;
const nextKey = (prefix = "ra") => `${prefix}-${++seq}`;

describe("Exact uncompressed coverage summary/scan & owner memory scope enforcement", () => {
  let root = "";
  let home = "";
  let rt: DaemonRuntime;

  const call = async (name: string, body: object = {}, actor = "user") =>
    (await rt.modules.call(actor, "keelbay_" + name, body)) as any;

  async function createApprovedMemory(roomId: string, topic: string, content: string) {
    const sent = await rt.bus.send({
      conversationId: roomId,
      senderId: "user",
      target: { kind: "participant", id: "user" },
      text: content,
      idempotencyKey: nextKey("ms"),
    });
    const search = await call("search", { roomId, query: "", forHandoff: true, ranked: false, limit: 30 });
    const hit = search.matches.find((m: any) => m.messageId === sent.message.id);
    const selection = { source: roomId, recipient: BUILDER, objective: "mem", refs: [hit.ref], allowLearning: true };
    const preview = await call("context_preview", selection);
    const grant = await call("context_grant", { selection, preview: preview.preview, idempotencyKey: nextKey("mg") });
    const proposed = await call("memory_propose", {
      kind: "fact",
      topic,
      content,
      grants: [grant.id],
      scope: { kind: "room", id: roomId },
    });
    await call("asset_decide", {
      assetId: proposed.assetId,
      version: proposed.id,
      hash: proposed.hash,
      expectedRevision: proposed.revision ?? 1,
      action: "adopt",
      reason: "approved",
    });
    return proposed.id as string;
  }

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "keelbay-search-coverage-"));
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
    const reg = rt.modules.service<Registry>("learning")!;
    await call("learning_configure", {
      expectedRevision: reg.runtime.policy.revision,
      enabled: ["memory", "individual", "team"],
      autoCapture: false,
      semantic: false,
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

  it("clean single room reports withGaps=0; 157 rooms with 1 unsupported PDF in last room reports withGaps=1, scan.unsupported=1, preserves gap room, and stays <= 14 KiB", async () => {
    const query = "COVER836";
    const csv = storeArtifact(rt, {
      conversationId: ROOM_A,
      name: `${query}.csv`,
      mime: "text/csv",
      content: Buffer.from(`${query} orange`),
    });
    await rt.bus.send({
      conversationId: ROOM_A,
      target: { kind: "participant", id: "user" },
      senderId: "user",
      text: query,
      artifactIds: [csv.id],
      idempotencyKey: nextKey("csv"),
    });

    const single = await call("unified_search", { roomId: ROOM_A, query, ranked: false }, BUILDER);
    for (const grp of [single.coverage.messages, single.coverage.attachments.name, single.coverage.attachments.content]) {
      expect(grp.complete).toBe(true);
      expect(grp.sourceSummary).toMatchObject({ total: 1, complete: 1, withGaps: 0 });
    }

    // Create 155 additional rooms (157 total with ROOM_A & ROOM_B), placing 1 unsupported PDF ONLY in the LAST room
    for (let i = 0; i < 155; i++) {
      const id = `room_cov_${i}`;
      rt.bus.createRoom({ id, title: id, createdBy: "user" });
      await rt.bus.joinRoom({ conversationId: id, participantId: "p_builder" });
      if (i !== 154) continue;
      const pdf = storeArtifact(rt, {
        conversationId: id,
        name: "one.pdf",
        mime: "application/pdf",
        content: Buffer.from("%PDF-1.4"),
      });
      await rt.bus.send({
        conversationId: id,
        target: { kind: "participant", id: "user" },
        senderId: "user",
        text: "file",
        artifactIds: [pdf.id],
        idempotencyKey: nextKey("pdf"),
      });
    }

    const raw = await call("search", { field: "attachmentText", query, ranked: false }, BUILDER);
    expect(raw.sourceSummary).toMatchObject({ total: 157, complete: 156, withGaps: 1 });
    expect(raw.coverage.some((s: any) => s.source === "room_cov_154" && s.unsupported === 1)).toBe(true);

    const unified = await call("unified_search", { query, ranked: false }, BUILDER);
    const contentCov = unified.coverage.attachments.content;
    expect(Buffer.byteLength(JSON.stringify(unified), "utf8")).toBeLessThanOrEqual(14 * 1024);
    expect(JSON.parse(serializeWithMcpBudget("keelbay_unified_search", unified)).error).toBeUndefined();
    expect(contentCov.sourceSummary).toMatchObject({ total: 157, complete: 156, withGaps: 1 });
    expect(contentCov.scan?.unsupported).toBe(1);
    expect(contentCov.sources?.some((s: any) => s.source === "room_cov_154" && s.unsupported === 1)).toBe(true);
    // Sole matching message & CSV hit still preserved!
    expect(unified.groups.messages).toHaveLength(1);
    expect(unified.groups.attachments).toHaveLength(1);

    // Extreme gap stress: when 20+ rooms ALL have unsupported PDFs, `summary_only` or `gaps_only`
    // compaction MUST still report exact uncompressed `withGaps` & `scan.unsupported`!
    for (let i = 0; i < 20; i++) {
      const id = `room_cov_${i}`;
      const pdf = storeArtifact(rt, {
        conversationId: id,
        name: `extra_${i}.pdf`,
        mime: "application/pdf",
        content: Buffer.from("%PDF-1.4"),
      });
      await rt.bus.send({
        conversationId: id,
        target: { kind: "participant", id: "user" },
        senderId: "user",
        text: "pdf",
        artifactIds: [pdf.id],
        idempotencyKey: nextKey("pdf-extra"),
      });
    }
    const manyGaps = await call("unified_search", { query, ranked: false }, BUILDER);
    expect(Buffer.byteLength(JSON.stringify(manyGaps), "utf8")).toBeLessThanOrEqual(14 * 1024);
    expect(manyGaps.coverage.attachments.content.sourceSummary).toMatchObject({
      total: 157,
      complete: 136,
      withGaps: 21,
    });
    expect(manyGaps.coverage.attachments.content.scan?.unsupported).toBe(21);
    expect(manyGaps.coverage.attachments.content.sources).toHaveLength(21);
    const direct = await call("search", { query, field: "attachmentText", ranked: false }, BUILDER);
    expect(direct.coverage.filter((s: any) => s.unsupported)).toHaveLength(21);
  });

  it("pages large gap details without advancing results or accepting stale scope", async () => {
    const ids = new Set<string>();
    for (let i = 0; i < 145; ++i) {
      const id = "room_" + "coverage_".repeat(7) + i;
      rt.bus.createRoom({ id, title: id, createdBy: "user" });
      await rt.bus.joinRoom({ conversationId: id, participantId: "p_builder" });
      ids.add(id);
      const file = storeArtifact(rt, {
        conversationId: id, name: "item.pdf", mime: "application/pdf", content: Buffer.from("%PDF-1.4"),
      });
      await rt.bus.send({ conversationId: id, senderId: "user", target: { kind: "participant", id: "user" },
        text: "audit", artifactIds: [file.id], idempotencyKey: nextKey() });
    }
    const input = { query: "audit", ranked: false, limit: 6 };
    const page = await call("unified_search", input, BUILDER);
    expect(page.groups.messages.length).toBeGreaterThan(0);
    const content = page.coverage.attachments.content;
    expect(content.sourceSummary.withGaps).toBe(ids.size);
    expect(content.sourceSummary.gapCursor).toBeTruthy();
    const first = content.sourceSummary.gapCursor;
    const args = { ...input, field: "attachmentText" };
    const seen = content.sources.map((s: any) => s.source);
    let gapCursor = first;
    while (gapCursor) {
      const details = await call("search", { ...args, gapCursor }, BUILDER);
      expect(details.matches).toEqual([]);
      expect(details.nextCursor).toBeNull();
      expect(details.coverage.length).toBeGreaterThan(0);
      expect(Buffer.byteLength(JSON.stringify(details))).toBeLessThanOrEqual(14 * 1024);
      for (const s of details.coverage) {
        expect(seen).not.toContain(s.source);
        seen.push(s.source);
      }
      gapCursor = details.sourceSummary.gapCursor;
    }
    expect(new Set(seen)).toEqual(ids);
    await expect(call("search", { ...args, gapCursor: first, query: "changed" }, BUILDER)).rejects.toThrow("stale_cursor");
    await expect(call("search", { ...args, gapCursor: first }, REVIEWER)).rejects.toThrow("stale_cursor");
    await rt.bus.leaveRoom({ conversationId: [...ids][0]!, participantId: "p_builder" });
    await expect(call("search", { ...args, gapCursor: first }, BUILDER)).rejects.toThrow("stale_cursor");
  }, 20000);

  it("owner keelbay_memory_search rejects workId/attemptId (work_scope_not_applicable) and never leaks another room's memory", async () => {
    const query = "MEMORYROOMRULE624";
    const memId = await createApprovedMemory(ROOM_B, `${query} scope`, `${query} local to room B`);

    const w = await call("work_start", {
      roomId: ROOM_A,
      assignee: BUILDER,
      objective: "Room A work",
      effect: "local",
      completionPolicy: "delivery",
      requiredItems: ["out"],
      idempotencyKey: nextKey("wa"),
    });
    await call(
      "work_submit",
      { workId: w.workId, attemptId: w.attemptId, consumed: [], items: [{ name: "out", text: "done" }], idempotencyKey: nextKey("sa") },
      BUILDER,
    );

    const unified = await call("unified_search", { query, ranked: false, workId: w.workId, attemptId: w.attemptId });
    expect(unified.coverage.memories.status).toBe("inapplicable");
    expect(unified.groups.memories).toHaveLength(0);

    await expect(
      call("memory_search", { query, ranked: false, workId: w.workId, attemptId: w.attemptId }),
    ).rejects.toThrow("work_scope_not_applicable");

    await expect(
      call("memory_search", { query, ranked: false, workId: "nonexistent", attemptId: "nonexistent" }),
    ).rejects.toThrow("work_scope_not_applicable");

    // Legitimate owner room-scoped query still returns Room B's memory cleanly
    const roomB = await call("memory_search", { query, ranked: false, roomId: ROOM_B });
    expect(roomB.entries.map((e: any) => e.version)).toEqual([memId]);
  });
});
