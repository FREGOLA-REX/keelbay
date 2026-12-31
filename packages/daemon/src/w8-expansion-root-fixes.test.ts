import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { isMemorySqlitePath, SqliteSnapshotStore, WriterLease } from "@keelbay/core/node";
import { startServer } from "./server.js";
import { routes } from "./server-routes.js";
import { parseEventCursor } from "./server-sse.js";

type EventStreamResyncFrame = {
  reason: "catchup_limit_exceeded" | "event_history_pruned";
  requestedSince: number;
  earliestAvailableSeq: number | null;
  latestSeq: number;
};

type WebApiStreamModule = {
  openEventStream: (
    since: number,
    onEvent: (event: unknown) => void,
    onState: (open: boolean, reason?: "error" | "heartbeat_timeout") => void,
    onProgress?: unknown,
    options?: {
      heartbeatTimeoutMs?: number;
      EventSourceCtor?: typeof EventSource;
      onResync?: (frame: EventStreamResyncFrame) => void;
    },
  ) => () => void;
};

type Started = Awaited<ReturnType<typeof startServer>>;
type SseFrame = { id?: string; event?: string; data?: string; comment?: string };

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const originalHome = process.env.KEELBAY_HOME;
const tempDirs: string[] = [];
const runningServers: Started[] = [];

function stopServer(started: Started): Promise<void> {
  return new Promise((resolveStop, rejectStop) => {
    started.server.close((err) => (err ? rejectStop(err) : resolveStop()));
  });
}

afterEach(async () => {
  for (const srv of runningServers.splice(0)) {
    await stopServer(srv).catch(() => {});
  }
  if (originalHome === undefined) delete process.env.KEELBAY_HOME;
  else process.env.KEELBAY_HOME = originalHome;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out.sort();
}

function ownerAuthHeader(home: string): string {
  const key = readFileSync(join(home, "control", "owner.key"), "utf8").trim();
  return `Bearer ${key}`;
}

async function readSseFrames(opts: {
  port: number;
  home: string;
  pathAndQuery: string;
  headers?: Record<string, string>;
  onConnected?: () => void;
  stopWhen: (frames: SseFrame[]) => boolean;
  timeoutMs?: number;
}): Promise<SseFrame[]> {
  return new Promise((resolveFrames, rejectFrames) => {
    const frames: SseFrame[] = [];
    let buffer = "";
    let done = false;
    let connectedFired = false;

    const finish = (err?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.destroy();
      if (err) rejectFrames(err);
      else resolveFrames(frames);
    };

    const timer = setTimeout(() => {
      finish(new Error(`SSE timed out after ${opts.timeoutMs ?? 5000}ms with ${frames.length} frames`));
    }, opts.timeoutMs ?? 5000);

    const req = request(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        path: opts.pathAndQuery,
        method: "GET",
        headers: {
          Authorization: ownerAuthHeader(opts.home),
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          finish(new Error(`Expected SSE 200, got ${res.statusCode}`));
          return;
        }
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buffer += chunk;
          let idx: number;
          while ((idx = buffer.indexOf("\n\n")) !== -1) {
            const rawBlock = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            const frame: SseFrame = {};
            const dataLines: string[] = [];
            for (const line of rawBlock.split("\n")) {
              if (line.startsWith(":")) frame.comment = line.slice(1).trim();
              else if (line.startsWith("id:")) frame.id = line.slice(3).trim();
              else if (line.startsWith("event:")) frame.event = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length > 0) frame.data = dataLines.join("\n");
            frames.push(frame);
            if (!connectedFired && frame.event === "turn_progress_snapshot") {
              connectedFired = true;
              opts.onConnected?.();
            }
            if (opts.stopWhen(frames)) {
              finish();
              return;
            }
          }
        });
        res.on("error", (err) => {
          if (!done) finish(err);
        });
      },
    );
    req.on("error", (err) => {
      if (!done) finish(err);
    });
    req.end();
  });
}

describe("Keelbay Wave 8 Expansion Root-Fix Closure (release-candidate)", () => {
  it("W8-DEFECT-01: POST /api/owner/disconnect-reader marks mutates=true and durably persists emitted ModuleChanged seqs before restart", async () => {
    const disconnectRoute = routes.find(
      (r) => r.method === "POST" && r.pattern.test("/api/owner/disconnect-reader"),
    );
    expect(disconnectRoute?.mutates).toBe(true);

    const home = mkdtempSync(join(tmpdir(), "keelbay-w8-d1-"));
    tempDirs.push(home);
    process.env.KEELBAY_HOME = home;

    const first = await startServer(0, { seedDemo: false, native: () => [] });
    runningServers.push(first);

    const seqBefore = first.runtime.bus.events.at(-1)?.seq ?? 0;
    const res = await fetch(`http://127.0.0.1:${first.port}/api/owner/disconnect-reader`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: ownerAuthHeader(home),
      },
      body: JSON.stringify({ sessionId: "s_reader_missing_is_still_emitted" }),
    });
    expect(res.status).toBe(200);

    const seqAfter = first.runtime.bus.events.at(-1)?.seq ?? 0;
    expect(seqAfter).toBe(seqBefore + 2);

    // Immediately verify SQLite MAX(seq) persisted BEFORE shutdown or any subsequent mutating call.
    const probe = new DatabaseSync(first.runtime.paths.db, { readOnly: true });
    try {
      const persistedMax = (probe.prepare("SELECT MAX(seq) AS maxSeq FROM events").get() as { maxSeq: number | null })
        .maxSeq;
      expect(persistedMax).toBe(seqAfter);
    } finally {
      probe.close();
    }

    // Reboot cleanly and verify the next emitted seq continues strictly monotonically without reusing seqAfter.
    await stopServer(first);
    runningServers.pop();

    const second = await startServer(0, { seedDemo: false, native: () => [] });
    runningServers.push(second);
    second.runtime.bus.moduleChanged("room_trust", "after_reboot");
    const nextSeq = second.runtime.bus.events.at(-1)!.seq;
    expect(nextSeq).toBeGreaterThan(seqAfter);
  });

  it("W8-DEFECT-02: isMemorySqlitePath enforces SQLite last-param-wins semantics and WriterLease fails closed on disk file: URIs", () => {
    expect(isMemorySqlitePath(":memory:")).toBe(true);
    expect(isMemorySqlitePath("file::memory:")).toBe(true);
    expect(isMemorySqlitePath("file::memory:?cache=shared")).toBe(true);
    expect(isMemorySqlitePath("file:mem?mode=memory#frag")).toBe(true);
    expect(isMemorySqlitePath("file:/tmp/x.db?mode=rwc&mode=memory")).toBe(true);
    expect(isMemorySqlitePath("file:/tmp/x.db?mode=rwc&mode=memory#frag")).toBe(true);

    // Trailing non-memory `mode` overrides an earlier `mode=memory` in SQLite URI parsing.
    expect(isMemorySqlitePath("file:/tmp/x.db?mode=memory&mode=rwc")).toBe(false);
    expect(isMemorySqlitePath("file:/tmp/x.db?mode=memory&mode=rwc#frag")).toBe(false);
    expect(isMemorySqlitePath("file:/tmp/x.db?mode=memory&mode=ro")).toBe(false);
    expect(isMemorySqlitePath("file:/tmp/x.db?mode=memory&mode=")).toBe(false);
    expect(isMemorySqlitePath("file::memory:?mode=rwc")).toBe(false);
    expect(isMemorySqlitePath("file:/tmp/x.db")).toBe(false);
    expect(isMemorySqlitePath("/tmp/keelbay.db")).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), "keelbay-w8-d2-"));
    tempDirs.push(dir);
    const sneakyDb = join(dir, "bypass.db");
    const sneakyUri = `file:${sneakyDb}?mode=memory&mode=rwc`;

    expect(() => new WriterLease(sneakyUri)).toThrow(/Unsupported disk SQLite URI/);
    expect(() => new SqliteSnapshotStore(sneakyUri)).toThrow(/Unsupported disk SQLite URI/);
    expect(existsSync(sneakyDb)).toBe(false);
    expect(existsSync(sneakyDb + ".writer")).toBe(false);

    // Legitimate in-memory URI with trailing mode=memory still works with zero disk sidecars.
    const memStore = new SqliteSnapshotStore("file:w8_mem_ok?mode=rwc&mode=memory#frag");
    memStore.close();
  });

  it("W8-DEFECT-03: SSE backfills >5,000 persisted events from SQLite with zero gaps and emits explicit event: resync when truncated or pruned", async () => {
    const home = mkdtempSync(join(tmpdir(), "keelbay-w8-d3-"));
    tempDirs.push(home);
    process.env.KEELBAY_HOME = home;

    const srv = await startServer(0, { seedDemo: false, native: () => [], sseHeartbeatIntervalMs: 120 });
    runningServers.push(srv);

    // Push 5,010 durable events so seq 1..10 are evicted from the 5,000-event in-memory ring.
    for (let i = 0; i < 5010; i += 1) {
      srv.runtime.bus.moduleChanged("w8_backfill", `e_${i}`);
    }
    srv.runtime.persist();
    const latestSeq = srv.runtime.bus.events.at(-1)!.seq;
    const oldestMemSeq = srv.runtime.bus.events[0]!.seq;
    expect(oldestMemSeq).toBeGreaterThan(5);
    expect(latestSeq).toBeGreaterThanOrEqual(5010);

    // 1) Normal SQLite backfill: Last-Event-ID: 1 recovers evicted seq 2..oldestMemSeq-1 + full hot ring with 0 gaps.
    const backfillFrames = await readSseFrames({
      port: srv.port,
      home,
      pathAndQuery: "/api/events/stream",
      headers: { "Last-Event-ID": "1" },
      stopWhen: (frames) => frames.some((f) => f.event === "turn_progress_snapshot"),
      timeoutMs: 10_000,
    });
    const resyncFrames = backfillFrames.filter((f) => f.event === "resync");
    expect(resyncFrames).toHaveLength(0);
    const busSeqs = backfillFrames
      .filter((f) => f.event === "bus" && f.id)
      .map((f) => Number(f.id));
    expect(busSeqs[0]).toBe(2);
    expect(busSeqs.at(-1)).toBe(latestSeq);
    expect(busSeqs.length).toBe(latestSeq - 1);
    for (let i = 1; i < busSeqs.length; i += 1) {
      expect(busSeqs[i]).toBe(busSeqs[i - 1]! + 1);
    }

    // 2) Truncated catchup cap emits explicit `event: resync` (catchup_limit_exceeded) and continues delivering live events.
    await stopServer(srv);
    runningServers.pop();

    const capped = await startServer(0, { seedDemo: false, native: () => [], sseMaxCatchupEvents: 50 });
    runningServers.push(capped);
    const cappedLatest = capped.runtime.bus.events.at(-1)!.seq;

    const truncatedFrames = await readSseFrames({
      port: capped.port,
      home,
      pathAndQuery: "/api/events/stream",
      headers: { "Last-Event-ID": "1" },
      onConnected: () => {
        capped.runtime.bus.moduleChanged("w8_after_resync", "live_post_resync");
      },
      stopWhen: (frames) =>
        frames.some((f) => f.event === "bus" && Number(f.id) === cappedLatest + 1),
      timeoutMs: 5000,
    });
    const truncResync = truncatedFrames.find((f) => f.event === "resync");
    expect(truncResync).toBeDefined();
    expect(truncResync?.id).toBeUndefined();
    expect(JSON.parse(truncResync!.data!)).toEqual({
      reason: "catchup_limit_exceeded",
      requestedSince: 1,
      earliestAvailableSeq: 1,
      latestSeq: cappedLatest,
    });
    const postResyncBus = truncatedFrames.filter((f) => f.event === "bus").map((f) => Number(f.id));
    expect(postResyncBus).toEqual([cappedLatest + 1]);

    // 3) Pruned SQLite EventLog emits `event: resync` (event_history_pruned) and streams remaining available events.
    await stopServer(capped);
    runningServers.pop();

    const pruneDb = new DatabaseSync(capped.runtime.paths.db);
    try {
      pruneDb.exec("DELETE FROM events WHERE seq <= 25;");
    } finally {
      pruneDb.close();
    }

    const pruned = await startServer(0, { seedDemo: false, native: () => [] });
    runningServers.push(pruned);
    const prunedFrames = await readSseFrames({
      port: pruned.port,
      home,
      pathAndQuery: "/api/events/stream",
      headers: { "Last-Event-ID": "5" },
      stopWhen: (frames) => frames.some((f) => f.event === "turn_progress_snapshot"),
      timeoutMs: 10_000,
    });
    const prunedResync = prunedFrames.find((f) => f.event === "resync");
    expect(prunedResync).toBeDefined();
    expect(JSON.parse(prunedResync!.data!)).toMatchObject({
      reason: "event_history_pruned",
      requestedSince: 5,
      earliestAvailableSeq: 26,
    });
    const prunedBusSeqs = prunedFrames.filter((f) => f.event === "bus").map((f) => Number(f.id));
    expect(prunedBusSeqs[0]).toBe(26);

    // 4) CHIEF-V11-01: Unified `maxCatchupEvents` cap also enforces `event: resync` on memory-only catchup.
    const memHome = mkdtempSync(join(tmpdir(), "keelbay-w8-d3-memcap-"));
    tempDirs.push(memHome);
    process.env.KEELBAY_HOME = memHome;
    const memCapped = await startServer(0, { seedDemo: false, native: () => [], sseMaxCatchupEvents: 5 });
    runningServers.push(memCapped);
    for (let i = 0; i < 12; i += 1) memCapped.runtime.bus.moduleChanged("w8_memcap", `m_${i}`);
    memCapped.runtime.persist();
    const memLatest = memCapped.runtime.bus.events.at(-1)!.seq;
    const memCapFrames = await readSseFrames({
      port: memCapped.port,
      home: memHome,
      pathAndQuery: "/api/events/stream?since=1",
      onConnected: () => {
        memCapped.runtime.bus.moduleChanged("w8_memcap", "live_after_memcap");
      },
      stopWhen: (frames) => frames.some((f) => f.event === "bus" && Number(f.id) === memLatest + 1),
      timeoutMs: 5000,
    });
    const memResync = memCapFrames.find((f) => f.event === "resync");
    expect(memResync).toBeDefined();
    expect(memResync?.id).toBeUndefined();
    expect(JSON.parse(memResync!.data!)).toMatchObject({
      reason: "catchup_limit_exceeded",
      requestedSince: 1,
      latestSeq: memLatest,
    });
    expect(memCapFrames.filter((f) => f.event === "bus").map((f) => Number(f.id))).toEqual([memLatest + 1]);
  });

  it("W8-DEFECT-03 (web client): openEventStream dispatches event: resync frames to onResync and data.ts refreshes on resync", async () => {
    const apiModulePath = join(REPO_ROOT, "apps/web/src/api.ts");
    const { openEventStream } = (await import(apiModulePath)) as WebApiStreamModule;
    const listeners = new Map<string, Array<(ev: MessageEvent) => void>>();
    let closedCount = 0;

    class FakeEventSource {
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: (() => void) | null = null;
      constructor(readonly url: string) {}
      addEventListener(type: string, fn: (ev: MessageEvent) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      }
      close() {
        closedCount += 1;
      }
    }

    const received: EventStreamResyncFrame[] = [];
    const close = openEventStream(
      1,
      () => {},
      () => {},
      undefined,
      {
        heartbeatTimeoutMs: 0,
        EventSourceCtor: FakeEventSource as unknown as typeof EventSource,
        onResync: (frame) => received.push(frame),
      },
    );

    const payload: EventStreamResyncFrame = {
      reason: "catchup_limit_exceeded",
      requestedSince: 1,
      earliestAvailableSeq: 1,
      latestSeq: 5020,
    };
    for (const fn of listeners.get("resync") ?? []) {
      fn({ data: JSON.stringify(payload) } as MessageEvent);
      fn({ data: "not-json" } as MessageEvent);
    }
    close();

    expect(closedCount).toBe(1);
    expect(received).toEqual([
      payload,
      {
        reason: "catchup_limit_exceeded",
        requestedSince: 1,
        earliestAvailableSeq: null,
        latestSeq: 1,
      },
    ]);

    const dataTs = readFileSync(join(REPO_ROOT, "apps/web/src/data.ts"), "utf8");
    expect(dataTs).toContain("const streamEpoch = authRevokeEpoch;");
    expect(dataTs).toContain("onResync:");
    expect(dataTs).toContain("if (!isCurrentStream()) return;");
    expect(dataTs).toContain("if (targetSeq > ui.seenSeq) ui.seenSeq = targetSeq;");
    expect(dataTs).toContain("void refresh().then(");
  });

  it("W8-DEFECT-04: parseEventCursor rejects malformed/non-canonical cursors without poisoning Last-Event-ID and clamps future cursors", async () => {
    expect(parseEventCursor("0")).toBe(0);
    expect(parseEventCursor("42")).toBe(42);
    expect(parseEventCursor(" 5000 ")).toBe(5000);
    expect(parseEventCursor(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);

    expect(parseEventCursor(undefined)).toBe(0);
    expect(parseEventCursor(null)).toBe(0);
    expect(parseEventCursor("")).toBe(0);
    expect(parseEventCursor("bad")).toBe(0);
    expect(parseEventCursor("-5")).toBe(0);
    expect(parseEventCursor("12.5")).toBe(0);
    expect(parseEventCursor("1e5")).toBe(0);
    expect(parseEventCursor("0123")).toBe(0);
    expect(parseEventCursor("Infinity")).toBe(0);
    expect(parseEventCursor("9007199254740993")).toBe(0);
    expect(parseEventCursor(["5", "10"])).toBe(0);

    const home = mkdtempSync(join(tmpdir(), "keelbay-w8-d4-"));
    tempDirs.push(home);
    process.env.KEELBAY_HOME = home;

    const srv = await startServer(0, { seedDemo: false, native: () => [], sseHeartbeatIntervalMs: 120 });
    runningServers.push(srv);
    for (let i = 0; i < 6; i += 1) srv.runtime.bus.moduleChanged("w8_cursor", `c_${i}`);
    srv.runtime.persist();
    const latestSeq = srv.runtime.bus.events.at(-1)!.seq;
    const resumeFrom = latestSeq - 2;

    // 1) `?since=bad` must NOT poison a valid `Last-Event-ID`.
    const framesBadSince = await readSseFrames({
      port: srv.port,
      home,
      pathAndQuery: "/api/events/stream?since=bad",
      headers: { "Last-Event-ID": String(resumeFrom) },
      stopWhen: (frames) => frames.some((f) => f.event === "turn_progress_snapshot"),
    });
    expect(framesBadSince.filter((f) => f.event === "bus").map((f) => Number(f.id))).toEqual([
      resumeFrom + 1,
      latestSeq,
    ]);

    // 2) Malformed `Last-Event-ID` must NOT poison a valid `?since`.
    const framesBadHeader = await readSseFrames({
      port: srv.port,
      home,
      pathAndQuery: `/api/events/stream?since=${resumeFrom}`,
      headers: { "Last-Event-ID": "NaN" },
      stopWhen: (frames) => frames.some((f) => f.event === "turn_progress_snapshot"),
    });
    expect(framesBadHeader.filter((f) => f.event === "bus").map((f) => Number(f.id))).toEqual([
      resumeFrom + 1,
      latestSeq,
    ]);

    // 3) ARCH-V11-P0-01: High/skip cursors (`?since=Number.MAX_SAFE_INTEGER` in bench.ts and `Last-Event-ID: 999999`)
    //    skip 100% of historical events while still delivering newly emitted live events (`seq = latestSeq + 1`).
    const liveSeqAfterMax = latestSeq + 1;
    const framesSkipMax = await readSseFrames({
      port: srv.port,
      home,
      pathAndQuery: `/api/events/stream?since=${Number.MAX_SAFE_INTEGER}`,
      onConnected: () => {
        srv.runtime.bus.moduleChanged("w8_cursor", "live_after_max_safe_int");
      },
      stopWhen: (frames) => frames.some((f) => f.event === "bus" && Number(f.id) === liveSeqAfterMax),
      timeoutMs: 5000,
    });
    expect(framesSkipMax.filter((f) => f.event === "bus").map((f) => Number(f.id))).toEqual([liveSeqAfterMax]);

    const liveSeqAfterFuture = liveSeqAfterMax + 1;
    const framesFuture = await readSseFrames({
      port: srv.port,
      home,
      pathAndQuery: "/api/events/stream",
      headers: { "Last-Event-ID": "999999" },
      onConnected: () => {
        srv.runtime.bus.moduleChanged("w8_cursor", "live_after_future_header");
      },
      stopWhen: (frames) => frames.some((f) => f.event === "bus" && Number(f.id) === liveSeqAfterFuture),
      timeoutMs: 5000,
    });
    expect(framesFuture.filter((f) => f.event === "bus").map((f) => Number(f.id))).toEqual([liveSeqAfterFuture]);
  });

  it("KEELBAY-V10-BRAND-LOCKUP-400PCT-CLIP & .sidebar sweep: enforces CSS_PX_FONT_HITS === 0 and pure container-relative containment", () => {
    const cssFiles = walkFiles(join(REPO_ROOT, "apps/web/src")).filter((f) => f.endsWith(".css"));
    expect(cssFiles.length).toBeGreaterThanOrEqual(7);

    const pxFontHits: string[] = [];
    for (const file of cssFiles) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, i) => {
        if (/font-size\s*:\s*[^;]*\b\d+(?:\.\d+)?px\b/i.test(line)) {
          pxFontHits.push(`${relative(REPO_ROOT, file)}:${i + 1}: ${line.trim()}`);
        }
      });
    }
    expect(pxFontHits).toEqual([]);

    const protoCss = readFileSync(join(REPO_ROOT, "apps/web/src/prototype.css"), "utf8");
    expect(protoCss).toContain("container-type: inline-size;");
    expect(protoCss).toContain("font-size: min(1.5rem, 13cqi);");
    expect(protoCss).toContain("width: min(1.875rem, 17cqi);");
    expect(protoCss).toContain("aspect-ratio: 1 / 1;");
    expect(protoCss).toContain("font-size: min(0.75rem, 11cqi);");

    const appearanceCss = readFileSync(join(REPO_ROOT, "apps/web/src/appearance.css"), "utf8");
    expect(appearanceCss).toContain("width: 34px;");
    expect(appearanceCss).toContain("max-width: 100%;");

    const workspaceCss = readFileSync(join(REPO_ROOT, "apps/web/src/workspace.css"), "utf8");
    expect(workspaceCss).toContain("#projectsNav svg");
    expect(workspaceCss).toContain("font-size: min(0.875rem, 11cqi);");
  });
});
