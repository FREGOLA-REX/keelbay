/**
 * Wave 21 Mode B (`release-candidate`) Root-Fix Regression Suite (`W21-DEFECT-01..06` + `WL-2`):
 * - W21-DEFECT-01 [P2]: `work-learning.ts` binds contributor attempts, `initial` file digests,
 *   and `teamAccess` into `frozen`/`authority` so withdrawing a contributor `WorkRelease` mutates
 *   `trace.authority` immediately and invalidates `Research.signal()` signatures (`work_evidence_changed`).
 * - W21-DEFECT-02 [P2]: `KeelbayClient` encodes `sessionId` via `agentPath()` across all 6 comms
 *   methods (`room`/`inbox`/`send`/`artifactGet`/`artifactPut`/`status`) and validates normalized
 *   URL origin + `/api/agent/` pathname before attaching `Authorization` or `x-keelbay-turn`.
 * - W21-DEFECT-03 [P2]: `KeelbayClient.watchCatalog()` advances `revision` ONLY after `changed()`
 *   succeeds (retrying on transient error without dropping updates) and invokes `changed()` at most
 *   once when `!stillPinned()` exits.
 * - W21-DEFECT-04 [P3]: `KeelbayClient` strips a canonical single trailing `/` on `baseUrl`
 *   (matching `new URL(base).href` accepted by `credentialPath()`) without laundering `///`.
 * - W21-DEFECT-05 [P3]: `KeelbayClient.watchCatalog()` URL-encodes `?watch=` revisions (`rev+1`).
 * - W21-DEFECT-06 [P3]: `KeelbayClient.watchCatalog()` retry backoff wakes immediately on abort.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KeelbayClient } from "../../mcp/src/client.js";
import { credentialPath } from "../../mcp/src/local.js";
import type { WorkService } from "./modules/work.js";
import { startServer } from "./server.js";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

describe("W21 expansion root fixes (work-learning.ts + packages/mcp/src/client.ts)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function startMockHttp(
    handler: RequestListener,
  ): Promise<{ base: string; close: () => Promise<void> }> {
    const srv = createHttpServer(handler);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const { port } = srv.address() as AddressInfo;
    const close = () =>
      new Promise<void>((r) => {
        srv.closeAllConnections();
        srv.close(() => r());
      });
    cleanups.push(close);
    return { base: `http://127.0.0.1:${port}`, close };
  }

  it("W21-DEFECT-01: work-learning.ts binds contributor attempts, initial digests, and teamAccess into trace.authority", async () => {
    const home = mkdtempSync(join(tmpdir(), "keelbay-w21-fix-wl1-"));
    const wd = mkdtempSync(join(tmpdir(), "keelbay-w21-fix-wd-"));
    cleanups.push(() => {
      rmSync(home, { recursive: true, force: true });
      rmSync(wd, { recursive: true, force: true });
    });

    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    cleanups.push(() => {
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
    });

    const { server, runtime, port } = await startServer(0, { seedDemo: false, native: () => [] });
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      runtime.modules.close();
      runtime.store.close();
    });

    const base = `http://127.0.0.1:${port}`;
    const ownerAuth = `Bearer ${readFileSync(join(home, "control", "owner.key"), "utf8").trim()}`;
    const agentAuth = (sessionId: string): string => {
      const p = credentialPath(home, base, sessionId);
      expect(p).toBeTruthy();
      const raw = readFileSync(p!, "utf8").trim();
      return `Bearer ${raw.startsWith("{") ? (JSON.parse(raw) as { token: string }).token : raw}`;
    };
    const api = async <T>(path: string, body?: unknown, auth = ownerAuth): Promise<T> => {
      const res = await fetch(base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), Authorization: auth },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`${path} failed (${res.status}): ${text}`);
      return JSON.parse(text) as T;
    };

    const sAuthor = await api<{ id: string }>("/api/sessions", {
      provider: "antigravity", nativeIdentity: "w21-fix-author", displayName: "Author", alias: "fix-author", host: "terminal", workdir: wd,
    });
    const sRev = await api<{ id: string }>("/api/sessions", {
      provider: "antigravity", nativeIdentity: "w21-fix-rev", displayName: "Reviewer", alias: "fix-rev", host: "terminal", workdir: wd,
    });

    const room = await api<{ id: string }>("/api/rooms", { title: "WL1 Fix Room" });
    const roomSrc = await api<{ id: string }>("/api/rooms", { title: "WL1 Source Room" });
    await api(`/api/rooms/${encodeURIComponent(room.id)}/members`, { participantId: "p_" + sAuthor.id.slice(2) });
    await api(`/api/rooms/${encodeURIComponent(room.id)}/members`, { participantId: "p_" + sRev.id.slice(2) });
    await api(`/api/rooms/${encodeURIComponent(roomSrc.id)}/members`, { participantId: "p_" + sAuthor.id.slice(2) });

    // Produce revocable WorkRelease R2 readable ONLY by sAuthor
    const wSrc = await api<{ workId: string }>("/api/tools/keelbay_work_start", {
      roomId: roomSrc.id, assignee: sAuthor.id, effect: "local", objective: "Produce R2", requiredItems: ["r2_doc"], idempotencyKey: "fix-src-start",
    });
    type WorkGetShape = {
      revision: number;
      selection?: string;
      steps: Array<{
        id: string;
        attempt?: { id: string; inputs: Array<{ ref: string }>; items: Array<{ ref: string }> };
        submission?: { arguments: Record<string, unknown> };
      }>;
    };
    const gSrc = await api<WorkGetShape>(`/api/agent/${encodeURIComponent(sAuthor.id)}/tools/keelbay_work_get`, { workId: wSrc.workId }, agentAuth(sAuthor.id));
    await api(`/api/agent/${encodeURIComponent(sAuthor.id)}/tools/keelbay_work_submit`, {
      ...gSrc.steps[0]!.submission!.arguments, items: [{ name: "r2_doc", text: "CONTRIBUTOR_SECRET_R2" }],
    }, agentAuth(sAuthor.id));
    const oSrc = await api<WorkGetShape>("/api/tools/keelbay_work_get", { workId: wSrc.workId });
    const srcRef = oSrc.steps[0]!.attempt!.items[0]!.ref;
    await api("/api/tools/keelbay_work_open", { workId: wSrc.workId, attemptId: oSrc.steps[0]!.attempt!.id, ref: srcRef, offset: 0, format: "text" });
    const oSrcReady = await api<WorkGetShape>("/api/tools/keelbay_work_get", { workId: wSrc.workId });
    const accSrc = await api<{ acceptanceId?: string; accepted?: { id: string }; id?: string }>("/api/tools/keelbay_work_accept", {
      workId: wSrc.workId, expectedRevision: oSrcReady.revision, selection: oSrcReady.selection, note: "Accept R2",
    });
    const accSrcId = accSrc.acceptanceId ?? accSrc.accepted?.id ?? accSrc.id!;
    const prevR2 = await api<{ preview: string }>("/api/tools/keelbay_work_publish_preview", {
      roomId: room.id, workId: wSrc.workId, acceptanceId: accSrcId, ref: srcRef, readers: [sAuthor.id], supportPrevious: false,
    });
    const pubR2 = await api<{ releaseId: string }>("/api/tools/keelbay_work_publish", {
      roomId: room.id, workId: wSrc.workId, acceptanceId: accSrcId, ref: srcRef, readers: [sAuthor.id], supportPrevious: false,
      preview: prevR2.preview, idempotencyKey: "fix-pub-r2",
    });

    const artRoom = await api<{ artifactId: string }>(`/api/agent/${encodeURIComponent(sRev.id)}/artifacts/put`, {
      conversationId: room.id, name: "rev-input.txt", mime: "text/plain", contentBase64: Buffer.from("REV_TRACK_DATA", "utf8").toString("base64"),
    }, agentAuth(sRev.id));
    const snap = await api<{ roomAudiences?: Record<string, { revision: number }> }>("/api/snapshot");
    const msgRoom = await api<{ message: { id: string; revision: number } }>(`/api/conversations/${encodeURIComponent(room.id)}/send`, {
      text: "Shared room attachment.", artifactIds: [artRoom.artifactId], expectedAudience: snap.roomAudiences?.[room.id]?.revision,
    });

    // 2-step parallel work: step1 (sAuthor) reads R2; step2 (sRev) reads rev-input.txt
    const plan = await api<{ workId: string }>("/api/tools/keelbay_plan_set", {
      roomId: room.id, title: "WL1 Parallel Work", objective: "Parallel contributor test", autoDispatch: false, idempotencyKey: "fix-plan",
      steps: [
        { id: "step1", title: "Author step", effect: "local", assignee: sAuthor.id, produces: ["d1"], sources: [{ releaseId: pubR2.releaseId, requireCurrent: true }] },
        { id: "step2", title: "Rev step", effect: "local", assignee: sRev.id, produces: ["d2"], sources: [{ messageId: msgRoom.message.id, revision: msgRoom.message.revision, artifactId: artRoom.artifactId }] },
      ],
    });
    const wPre1 = await api<WorkGetShape>("/api/tools/keelbay_work_get", { workId: plan.workId });
    await api("/api/tools/keelbay_work_dispatch", { workId: plan.workId, expectedRevision: wPre1.revision, stepId: "step1", idempotencyKey: "fix-d1" });
    const g1 = await api<WorkGetShape>(`/api/agent/${encodeURIComponent(sAuthor.id)}/tools/keelbay_work_get`, { workId: plan.workId }, agentAuth(sAuthor.id));
    const st1 = g1.steps.find((s) => s.id === "step1")!;
    await api(`/api/agent/${encodeURIComponent(sAuthor.id)}/tools/keelbay_work_open`, { workId: plan.workId, attemptId: st1.attempt!.id, ref: st1.attempt!.inputs[0]!.ref, offset: 0, format: "text" }, agentAuth(sAuthor.id));
    const g1b = await api<WorkGetShape>(`/api/agent/${encodeURIComponent(sAuthor.id)}/tools/keelbay_work_get`, { workId: plan.workId }, agentAuth(sAuthor.id));
    await api(`/api/agent/${encodeURIComponent(sAuthor.id)}/tools/keelbay_work_submit`, {
      ...g1b.steps.find((s) => s.id === "step1")!.submission!.arguments, items: [{ name: "d1", text: "done1" }],
    }, agentAuth(sAuthor.id));

    const wPre2 = await api<WorkGetShape>("/api/tools/keelbay_work_get", { workId: plan.workId });
    await api("/api/tools/keelbay_work_dispatch", { workId: plan.workId, expectedRevision: wPre2.revision, stepId: "step2", idempotencyKey: "fix-d2" });
    const g2 = await api<WorkGetShape>(`/api/agent/${encodeURIComponent(sRev.id)}/tools/keelbay_work_get`, { workId: plan.workId }, agentAuth(sRev.id));
    const st2 = g2.steps.find((s) => s.id === "step2")!;
    await api(`/api/agent/${encodeURIComponent(sRev.id)}/tools/keelbay_work_open`, { workId: plan.workId, attemptId: st2.attempt!.id, ref: st2.attempt!.inputs[0]!.ref, offset: 0, format: "text" }, agentAuth(sRev.id));
    const g2b = await api<WorkGetShape>(`/api/agent/${encodeURIComponent(sRev.id)}/tools/keelbay_work_get`, { workId: plan.workId }, agentAuth(sRev.id));
    await api(`/api/agent/${encodeURIComponent(sRev.id)}/tools/keelbay_work_submit`, {
      ...g2b.steps.find((s) => s.id === "step2")!.submission!.arguments, items: [{ name: "d2", text: "done2" }],
    }, agentAuth(sRev.id));

    const workSvc = runtime.modules.service<WorkService>("work")!;
    const traceBefore = workSvc.learningTrace(plan.workId, st2.attempt!.id);
    const authBefore = sha256(JSON.stringify(traceBefore.authority));
    expect(traceBefore.initial.at(-1)!.files).toHaveLength(2);
    expect(JSON.stringify(traceBefore.authority)).toContain(st1.attempt!.id);

    // Withdraw contributor R2 release -> initial shrinks 2->1 AND trace.authority MUST change!
    await api("/api/tools/keelbay_work_withdraw", { releaseId: pubR2.releaseId });
    const traceAfter = workSvc.learningTrace(plan.workId, st2.attempt!.id);
    const authAfter = sha256(JSON.stringify(traceAfter.authority));
    expect(traceAfter.initial.at(-1)!.files).toHaveLength(1);
    expect(authAfter).not.toBe(authBefore);
  });

  it("W21-DEFECT-02: KeelbayClient encodes sessionId across all comms methods and blocks dot-segment credential leakage", async () => {
    const home = mkdtempSync(join(tmpdir(), "keelbay-w21-fix-mc1-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));

    const seen: Array<{ url: string; auth?: string; turn?: string }> = [];
    const { base } = await startMockHttp((req, res) => {
      seen.push({
        url: req.url ?? "",
        auth: req.headers.authorization,
        turn: req.headers["x-keelbay-turn"] as string | undefined,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    const evilSess = "../../other/endpoint#";
    const turn = "turn_w21";
    const credFile = credentialPath(home, base, evilSess, turn)!;
    mkdirSync(join(home, "bindings"), { recursive: true });
    writeFileSync(credFile, "tok-mc1-secret", "utf8");

    const client = new KeelbayClient(base, { sessionId: evilSess, turnRunId: turn, home });
    await client.room();
    await client.inbox();
    await client.send({ text: "hi" });
    await client.artifactGet({ artifactId: "a1" });
    await client.artifactPut({ name: "x.txt", contentBase64: "YQ==" });
    await client.status("idle");

    const encoded = encodeURIComponent(evilSess);
    expect(seen).toHaveLength(6);
    for (const r of seen) {
      expect(r.url.startsWith(`/api/agent/${encoded}/`)).toBe(true);
      expect(r.url).not.toBe("/other/endpoint");
      expect(r.auth).toBe("Bearer tok-mc1-secret");
      expect(r.turn).toBe(turn);
    }
  });

  it("W21-DEFECT-03/05/06: watchCatalog preserves revision on transient changed() throw, never double-invokes on exit, encodes ?watch=, and aborts immediately", async () => {
    const home = mkdtempSync(join(tmpdir(), "keelbay-w21-fix-mc234-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, "bindings"), { recursive: true });

    // (a) Transient changed() throw preserves previous revision & retries; `?watch=` encodes `+`!
    const seenWatches: string[] = [];
    const { base: baseA } = await startMockHttp((req, res) => {
      const u = new URL(req.url!, "http://127.0.0.1");
      const w = u.searchParams.get("watch") ?? "";
      seenWatches.push(w);
      res.writeHead(200, { "Content-Type": "application/json" });
      if (w === "rev+1") {
        res.end(JSON.stringify({ revision: "rev+2" }));
      } else {
        // Hold second revision open briefly until aborted
        setTimeout(() => { try { res.end(JSON.stringify({ revision: "rev+2" })); } catch {} }, 5000).unref();
      }
    });
    writeFileSync(credentialPath(home, baseA, "s_mc2")!, "tok_mc2", "utf8");
    const cA = new KeelbayClient(baseA, { sessionId: "s_mc2", home });
    const acA = new AbortController();
    let changedCallsA = 0;
    const watchA = cA.watchCatalog("rev+1", acA.signal, async () => {
      changedCallsA++;
      if (changedCallsA === 1) throw new Error("transient_mcp_err");
      // Second call succeeds -> abort cleanly after revision advances
      setTimeout(() => acA.abort(), 50);
    });
    await watchA;
    expect(seenWatches[0]).toBe("rev+1");
    expect(seenWatches[1]).toBe("rev+1"); // Retried old revision rather than skipping to rev+2!
    expect(changedCallsA).toBe(2);

    // (b) Abort during retry backoff wakes immediately (< 250ms, not 2000ms)!
    const { base: baseB } = await startMockHttp((_req, res) => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "temporary_500" }));
    });
    writeFileSync(credentialPath(home, baseB, "s_mc4")!, "tok_mc4", "utf8");
    const cB = new KeelbayClient(baseB, { sessionId: "s_mc4", home });
    const acB = new AbortController();
    const watchB = cB.watchCatalog("r1", acB.signal, async () => {});
    await new Promise((r) => setTimeout(r, 80));
    const t0 = Date.now();
    acB.abort();
    await watchB;
    expect(Date.now() - t0).toBeLessThan(250);

    // (c) Unpinned exit when changed() throws invokes changed() AT MOST ONCE (not twice!)
    let releasePoll!: () => void;
    const pollGate = new Promise<void>((r) => { releasePoll = r; });
    const { base: basePair } = await startMockHttp((req, res) => {
      if (req.url === "/api/pair/request") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "123456", expiresAt: Date.now() + 60_000 }));
      } else if (req.url === "/api/pair/claim") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ state: "paired", token: "tok_pair", sessionId: "s_pair" }));
      } else if (req.url?.includes("watch=")) {
        void pollGate.then(() => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ revision: "r1" }));
        });
      } else {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "identity_required" }));
      }
    });
    const cPair = new KeelbayClient(basePair);
    const paired = await cPair.pair();
    expect(paired.state).toBe("paired");
    const acPair = new AbortController();
    let exitChangedCalls = 0;
    let watchErr: string | null = null;
    const pPair = cPair.watchCatalog("r1", acPair.signal, async () => {
      exitChangedCalls++;
      throw new Error("exit_changed_once");
    }).catch((err: unknown) => {
      watchErr = err instanceof Error ? err.message : String(err);
    });
    await new Promise((r) => setTimeout(r, 60));
    await cPair.catalog().catch(() => {}); // 401 clears pairing credentials -> stillPinned() becomes false
    releasePoll();
    await pPair;
    expect(exitChangedCalls).toBe(1);
    expect(watchErr).toBe("exit_changed_once");
  });

  it("W21-DEFECT-04: KeelbayClient strips canonical single trailing '/' on baseUrl without laundering multi-slash invalid URLs", async () => {
    const home = mkdtempSync(join(tmpdir(), "keelbay-w21-fix-mc5-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    cleanups.push(() => {
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
    });

    const { server, runtime, port } = await startServer(0, { seedDemo: false, native: () => [] });
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      runtime.modules.close();
      runtime.store.close();
    });

    const canonicalHref = new URL(`http://127.0.0.1:${port}`).href; // ends with single "/"
    expect(canonicalHref.endsWith("/")).toBe(true);
    expect(credentialPath(home, canonicalHref, "s_ok")).toBeTruthy();

    const cSlash = new KeelbayClient(canonicalHref);
    const cat = await cSlash.catalog();
    expect(Array.isArray(cat.tools)).toBe(true);

    // Multi-slash invalid URL must NOT be laundered into credentialPath()
    expect(credentialPath(home, `http://127.0.0.1:${port}///`, "s_bad")).toBeUndefined();
  });
});
