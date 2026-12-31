import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fileContentPage } from "./modules/file-content.js";
import type { Entry } from "./modules/history-page.js";
import { finalizeRankedWindow, parseRankedWindowCursor } from "./modules/search-progress.js";
import { startServer } from "./server.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function makeAttachmentEntry(opts: {
  id: string;
  name: string;
  offset: number;
  revision?: number;
  hash?: string;
}): Entry {
  return {
    ref: `ref_${opts.id}`,
    kind: "message",
    role: "input",
    source: "room_w20b",
    key: `k_${opts.id}`,
    messageId: `m_${opts.id}`,
    revision: opts.revision ?? 1,
    time: "2026-12-30T12:00:00Z",
    text: "",
    parents: [`p_${opts.id}`],
    attachment: {
      name: opts.name,
      byteSize: 400,
      version: 1,
    },
    attachmentOffset: opts.offset,
    original: {
      id: opts.id,
      workspaceId: "ws_w20b",
      conversationId: "room_w20b",
      hash: opts.hash ?? `h_${opts.id}`,
      mime: "text/plain",
      byteSize: 400,
      originalName: opts.name,
      version: 1,
      storageKey: `art_${opts.id}`,
      createdBy: "user",
      createdAt: "2026-12-30T12:00:00Z",
    },
  };
}

describe("Wave 20b root fixes (file-content, work-results sibling, catalog-projects)", () => {
  it("W20B-DEFECT-01: fileContentPage continuingWindow rejects vanished or shifted non-doc slots with stale_cursor", async () => {
    const blobs = new Map<string, Buffer>([
      ["s0", Buffer.from("W20B_RANK_ALPHA first " + "x".repeat(320), "utf8")],
      ["s1", Buffer.from("W20B_RANK_ALPHA second " + "y".repeat(320), "utf8")],
      ["s2", Buffer.from([0x00, 0x01, 0x02])], // binary NUL -> non-doc (text === undefined)
      ["s3", Buffer.from([0x00, 0x03, 0x04])], // binary NUL -> non-doc (text === undefined)
      ["s4_shifted", Buffer.from([0x00, 0x05, 0x06])],
    ]);
    const page1Entries = [
      makeAttachmentEntry({ id: "s0", name: "a.txt", offset: 0 }),
      makeAttachmentEntry({ id: "s1", name: "b.txt", offset: 1 }),
      makeAttachmentEntry({ id: "s2", name: "c.bin", offset: 2 }),
      makeAttachmentEntry({ id: "s3", name: "d.bin", offset: 3 }),
    ];
    const read = (orig: NonNullable<Entry["original"]>): Buffer => {
      const buf = blobs.get(orig.id);
      if (!buf) throw new Error("missing_blob");
      return buf;
    };

    const page1 = await fileContentPage(
      (function* () {
        for (const e of page1Entries) yield e;
      })(),
      ["room_w20b"],
      "W20B_RANK_ALPHA",
      false,
      10,
      () => true,
      read,
      { byName: false, wireBudgetBytes: 900, semanticRevision: "sem-1" },
    );
    expect(page1.truncatedByBudget).toBe(true);
    expect("rankedContinuation" in page1 && page1.rankedContinuation !== undefined).toBe(true);
    if (!("rankedContinuation" in page1) || !page1.rankedContinuation) {
      throw new Error("expected rankedContinuation");
    }
    const contCursor = page1.rankedContinuation;
    expect(contCursor.slotOffset).toBe(4);
    expect(contCursor.rankIndex).toBe(1);

    // Unchanged stream continues cleanly with exact windowEnd === 4
    const page2Ok = await fileContentPage(
      (function* () {
        for (const e of page1Entries) yield e;
      })(),
      ["room_w20b"],
      "W20B_RANK_ALPHA",
      false,
      10,
      () => true,
      read,
      { byName: false, wireBudgetBytes: 6000, semanticRevision: "sem-1", windowCursor: contCursor },
    );
    expect("windowEnd" in page2Ok && page2Ok.windowEnd).toBe(4);
    expect(page2Ok.slotKeys.length).toBe(4);
    expect(page2Ok.matches.map((m) => m.ref)).toEqual([page1.matches[0]?.ref === "ref_s0" ? "ref_s1" : "ref_s0"]);

    // Case A: Trailing non-doc slots vanish (stream shrinks from 4 -> 2) -> MUST throw stale_cursor
    expect(() =>
      fileContentPage(
        (function* () {
          for (const e of page1Entries.slice(0, 2)) yield e;
        })(),
        ["room_w20b"],
        "W20B_RANK_ALPHA",
        false,
        10,
        () => true,
        read,
        { byName: false, wireBudgetBytes: 6000, semanticRevision: "sem-1", windowCursor: contCursor },
      ),
    ).toThrow("stale_cursor");

    // Case B: Non-doc slot `s2` shifts to `s4_shifted` -> MUST throw stale_cursor
    const shiftedEntries = [
      makeAttachmentEntry({ id: "s0", name: "a.txt", offset: 0 }),
      makeAttachmentEntry({ id: "s1", name: "b.txt", offset: 1 }),
      makeAttachmentEntry({ id: "s4_shifted", name: "e.bin", offset: 2 }),
      makeAttachmentEntry({ id: "s3", name: "d.bin", offset: 3 }),
    ];
    expect(() =>
      fileContentPage(
        (function* () {
          for (const e of shiftedEntries) yield e;
        })(),
        ["room_w20b"],
        "W20B_RANK_ALPHA",
        false,
        10,
        () => true,
        read,
        { byName: false, wireBudgetBytes: 6000, semanticRevision: "sem-1", windowCursor: contCursor },
      ),
    ).toThrow("stale_cursor");
  });

  it("W20B-DEFECT-03: fileContentPage windowHash binds SHA-256 of doc text so same-length filename swaps trigger stale_cursor", async () => {
    const initial = [
      makeAttachmentEntry({ id: "s0", name: "alpha_spec_1.txt", offset: 0, hash: "h0" }),
      makeAttachmentEntry({ id: "s1", name: "zz_alpha___2.txt", offset: 1, hash: "h1" }),
    ];
    const page1 = await fileContentPage(
      (function* () {
        for (const e of initial) yield e;
      })(),
      ["room_w20b"],
      "alpha_spec",
      true,
      10,
      () => true,
      () => Buffer.from("unused"),
      { byName: true, wireBudgetBytes: 750, semanticRevision: "sem-1" },
    );
    expect("rankedContinuation" in page1 && page1.rankedContinuation !== undefined).toBe(true);
    if (!("rankedContinuation" in page1) || !page1.rankedContinuation) {
      throw new Error("expected rankedContinuation");
    }
    const contCursor = page1.rankedContinuation;

    // Swap the two 16-char filenames in place (same revision=1 & original.hash) -> MUST throw stale_cursor
    const swapped = [
      makeAttachmentEntry({ id: "s0", name: "zz_alpha___2.txt", offset: 0, hash: "h0" }),
      makeAttachmentEntry({ id: "s1", name: "alpha_spec_1.txt", offset: 1, hash: "h1" }),
    ];
    expect(() =>
      fileContentPage(
        (function* () {
          for (const e of swapped) yield e;
        })(),
        ["room_w20b"],
        "alpha_spec",
        true,
        10,
        () => true,
        () => Buffer.from("unused"),
        { byName: true, wireBudgetBytes: 6000, semanticRevision: "sem-1", windowCursor: contCursor },
      ),
    ).toThrow("stale_cursor");
  });

  it("W20B-DEFECT-01+03 sibling intercept: shared finalizeRankedWindow & work-results reject non-doc drift and same-length text swaps", () => {
    const mkHash = (items: string[]) => {
      const h = createHash("sha256");
      for (const item of items) h.update(item);
      return h;
    };
    const baseDocs = [
      { key: "k0", text: "alpha_spec_1.txt", revision: 1, hash: "h0" },
      { key: "k1", text: "zz_alpha___2.txt", revision: 1, hash: "h1" },
    ];
    const page1 = finalizeRankedWindow({
      wc: { slotOffset: 0, rankIndex: 0 },
      continuingWindow: false,
      transitioningFromRankedCursor: false,
      windowStart: 0,
      windowEnd: 4,
      scannedSlot: 4,
      priorWindowHash: mkHash([]),
      endWindowHash: mkHash(["s0", "s1", "s2_bin", "s3_bin"]),
      docs: baseDocs,
      semanticRevision: "sem-1",
    });

    const wc = parseRankedWindowCursor(`${"a".repeat(64)}.4.1.0.${page1.windowHash}`);
    // Unchanged continuation passes
    const contOk = finalizeRankedWindow({
      wc,
      continuingWindow: true,
      transitioningFromRankedCursor: false,
      windowStart: 0,
      windowEnd: 4,
      scannedSlot: 4,
      priorWindowHash: mkHash([]),
      endWindowHash: mkHash(["s0", "s1", "s2_bin", "s3_bin"]),
      docs: baseDocs,
      semanticRevision: "sem-1",
    });
    expect(contOk.windowEnd).toBe(4);
    expect(contOk.windowHash).toBe(page1.windowHash);

    // Truncated non-doc tail (`scannedSlot: 2 < wc.slotOffset: 4`) rejected with stale_cursor
    expect(() =>
      finalizeRankedWindow({
        wc,
        continuingWindow: true,
        transitioningFromRankedCursor: false,
        windowStart: 0,
        windowEnd: 4,
        scannedSlot: 2,
        priorWindowHash: mkHash([]),
        endWindowHash: mkHash(["s0", "s1"]),
        docs: baseDocs,
        semanticRevision: "sem-1",
      }),
    ).toThrow("stale_cursor");

    // Shifted non-doc slot (`s2_bin -> s4_bin`) rejected with stale_cursor
    expect(() =>
      finalizeRankedWindow({
        wc,
        continuingWindow: true,
        transitioningFromRankedCursor: false,
        windowStart: 0,
        windowEnd: 4,
        scannedSlot: 4,
        priorWindowHash: mkHash([]),
        endWindowHash: mkHash(["s0", "s1", "s4_bin", "s3_bin"]),
        docs: baseDocs,
        semanticRevision: "sem-1",
      }),
    ).toThrow("stale_cursor");

    // Same-length doc text swap rejected with stale_cursor
    expect(() =>
      finalizeRankedWindow({
        wc,
        continuingWindow: true,
        transitioningFromRankedCursor: false,
        windowStart: 0,
        windowEnd: 4,
        scannedSlot: 4,
        priorWindowHash: mkHash([]),
        endWindowHash: mkHash(["s0", "s1", "s2_bin", "s3_bin"]),
        docs: [
          { key: "k0", text: "zz_alpha___2.txt", revision: 1, hash: "h0" },
          { key: "k1", text: "alpha_spec_1.txt", revision: 1, hash: "h1" },
        ],
        semanticRevision: "sem-1",
      }),
    ).toThrow("stale_cursor");
  });

  it("W20B-DEFECT-02: setTrustPolicy & revokeTrustPolicy revoke only policy.grantIds and preserve manual grants with project_trust: idempotencyKey", async () => {
    const isoHome = realpathSync(mkdtempSync(join(tmpdir(), "keelbay-w20b-ut-home-")));
    const isoWd = realpathSync(mkdtempSync(join(tmpdir(), "keelbay-w20b-ut-wd-")));
    const prevHome = process.env.KEELBAY_HOME;
    const prevExplicit = process.env.KEELBAY_REQUIRE_EXPLICIT_HOME;
    process.env.KEELBAY_HOME = isoHome;
    process.env.KEELBAY_REQUIRE_EXPLICIT_HOME = "1";

    const started = await startServer(0, { seedDemo: false, native: () => [] });
    cleanups.push(async () => {
      started.server.closeAllConnections();
      await new Promise<void>((r) => started.server.close(() => r()));
      started.runtime.modules.close();
      started.runtime.store.close();
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
      if (prevExplicit === undefined) delete process.env.KEELBAY_REQUIRE_EXPLICIT_HOME;
      else process.env.KEELBAY_REQUIRE_EXPLICIT_HOME = prevExplicit;
      rmSync(isoHome, { recursive: true, force: true });
      rmSync(isoWd, { recursive: true, force: true });
    });

    const base = `http://127.0.0.1:${started.port}`;
    const ownerAuth = `Bearer ${readFileSync(join(isoHome, "control", "owner.key"), "utf8").trim()}`;
    const post = async <T>(path: string, body?: unknown): Promise<T> => {
      const res = await fetch(base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          Authorization: ownerAuth,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      expect(res.ok, `${path} failed (${res.status}): ${text}`).toBe(true);
      return JSON.parse(text) as T;
    };

    const sA = await post<{ id: string }>("/api/sessions", {
      provider: "antigravity",
      nativeIdentity: "w20b-ut-a",
      displayName: "UT A",
      alias: "ut-a",
      host: "terminal",
      workdir: isoWd,
    });
    const sB = await post<{ id: string }>("/api/sessions", {
      provider: "antigravity",
      nativeIdentity: "w20b-ut-b",
      displayName: "UT B",
      alias: "ut-b",
      host: "terminal",
      workdir: isoWd,
    });
    const room = await post<{ id: string }>("/api/rooms", { title: "W20b Grant Isolation Room" });
    await post(`/api/rooms/${encodeURIComponent(room.id)}/members`, { participantId: "p_" + sA.id.slice(2) });
    const snap = await post<{ roomAudiences?: Record<string, { revision?: string }> }>("/api/snapshot");
    const audRev = snap.roomAudiences?.[room.id]?.revision;
    await post(`/api/conversations/${encodeURIComponent(room.id)}/send`, {
      text: "Baseline room message for W20B-DEFECT-02 grant isolation test",
      ...(audRev !== undefined ? { expectedAudience: audRev } : {}),
    });

    const proj = await post<{ id: string }>("/api/tools/keelbay_project_set", {
      title: "W20b Grant Isolation Project",
      sources: [room.id],
    });

    // Owner issues manual context grant whose idempotencyKey starts with "project_trust:"
    const selection = {
      source: room.id,
      recipient: sB.id,
      projectId: proj.id,
      objective: "Manual independent owner grant with colliding prefix",
      all: true,
    };
    const preview = await post<{ preview: string }>("/api/tools/keelbay_context_preview", selection);
    const manualGrant = await post<{ id?: string; grant?: { id: string } }>("/api/tools/keelbay_context_grant", {
      selection,
      preview: preview.preview,
      idempotencyKey: "project_trust:manual-owner-grant-1",
    });
    const manualGrantId = manualGrant.grant?.id ?? manualGrant.id ?? "";
    expect(manualGrantId.length).toBeGreaterThan(0);

    const getGrantState = async (grantId: string) => {
      const ov = await post<{ grants?: Array<{ id: string; state: string }> }>("/api/tools/keelbay_context_overview", {});
      return ov.grants?.find((g) => g.id === grantId)?.state;
    };
    expect(await getGrantState(manualGrantId)).toBe("active");

    // 1) Set Trust Policy rev=1 -> manual grant MUST stay active, policy grant #1 active
    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    const policy1 = await post<{ revision: number; grantIds: string[] }>("/api/tools/keelbay_project_trust_set", {
      projectId: proj.id,
      allowedSources: [room.id],
      excludedSources: [],
      targetSessions: [sB.id],
      expiresAt: futureIso,
    });
    expect(policy1.revision).toBe(1);
    expect(policy1.grantIds).toHaveLength(1);
    const policyGrant1Id = policy1.grantIds[0]!;
    expect(await getGrantState(policyGrant1Id)).toBe("active");
    expect(await getGrantState(manualGrantId)).toBe("active");

    // 2) Update Trust Policy rev=2 -> policy grant #1 revoked, policy grant #2 active, manual grant STILL active!
    const policy2 = await post<{ revision: number; grantIds: string[] }>("/api/tools/keelbay_project_trust_set", {
      projectId: proj.id,
      expectedRevision: 1,
      allowedSources: [room.id],
      excludedSources: [],
      targetSessions: [sB.id],
      expiresAt: futureIso,
      objective: "Updated policy rev=2",
    });
    expect(policy2.revision).toBe(2);
    expect(policy2.grantIds).toHaveLength(1);
    const policyGrant2Id = policy2.grantIds[0]!;
    expect(await getGrantState(policyGrant1Id)).toBe("revoked");
    expect(await getGrantState(policyGrant2Id)).toBe("active");
    expect(await getGrantState(manualGrantId)).toBe("active");

    // 3) Revoke Trust Policy -> policy grant #2 revoked (revokedGrants === 1), manual grant STILL active!
    const revoked = await post<{ revision: number; revokedGrants: number; active: boolean }>(
      "/api/tools/keelbay_project_trust_revoke",
      { projectId: proj.id },
    );
    expect(revoked.revision).toBe(3);
    expect(revoked.revokedGrants).toBe(1);
    expect(revoked.active).toBe(false);
    expect(await getGrantState(policyGrant2Id)).toBe("revoked");
    expect(await getGrantState(manualGrantId)).toBe("active");
  });
});
