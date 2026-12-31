import { request as httpRequest, type IncomingMessage } from "node:http";
import { createConnection } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { TurnProgressAdapterEvent } from "@keelbay/adapters";
import { startServer } from "./server.js";
import { ownerKeyPath } from "./identity.js";
import {
  MAX_GLOBAL_PROGRESS_BYTES,
  MAX_TURN_TEXT_BYTES,
  MAX_TURN_TOOLS,
  TurnProgressHub,
  trimHeadToUtf8Bytes,
  type TurnProgressDeltaFrame,
  type TurnProgressDoneFrame,
} from "./turn-progress-hub.js";

type Started = Awaited<ReturnType<typeof startServer>>;
type SseFrame = { id?: string; event?: string; data?: string; raw: string };

function hasOrphanSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function makeEvent(overrides: Partial<TurnProgressAdapterEvent> = {}): TurnProgressAdapterEvent {
  return {
    sessionId: "s_1",
    conversationId: "room_1",
    messageId: "m_1",
    turnRunId: "run_1",
    attemptId: "att_1",
    bindingEpoch: 1,
    deliveryConfirmed: true,
    delta: { kind: "text_delta", text: "hi" },
    at: Date.now(),
    ...overrides,
  };
}

function openSse(
  port: number,
  headers: Record<string, string>,
  path = "/api/events/stream?since=0",
  options: { retainLane2Payloads?: boolean } = {},
) {
  const retainLane2Payloads = options.retainLane2Payloads ?? true;
  return new Promise<{
    res: IncomingMessage;
    frames: SseFrame[];
    rawChunks: string[];
    closed: Promise<void>;
    isClosed: () => boolean;
    close: () => void;
  }>((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method: "GET", headers },
      (res) => {
        const frames: SseFrame[] = [];
        const rawChunks: string[] = [];
        let buf = "";
        let closedFlag = false;
        let resolveClosed!: () => void;
        const closed = new Promise<void>((r) => {
          resolveClosed = () => {
            closedFlag = true;
            r();
          };
        });
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          if (retainLane2Payloads) rawChunks.push(chunk);
          buf += chunk;
          let sep: number;
          while ((sep = buf.indexOf("\n\n")) >= 0) {
            const raw = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            if (!raw || raw.startsWith(":")) continue;
            const frame: SseFrame = { raw: retainLane2Payloads ? raw : "" };
            for (const line of raw.split("\n")) {
              if (line.startsWith("id:")) frame.id = line.slice(3).trim();
              else if (line.startsWith("event:")) frame.event = line.slice(6).trim();
              else if (line.startsWith("data:")) {
                const payload = line.slice(5).trim();
                if (retainLane2Payloads || frame.event !== "turn_progress") frame.data = payload;
              }
            }
            frames.push(frame);
          }
        });
        res.on("end", resolveClosed);
        res.on("close", resolveClosed);
        res.socket?.on("close", resolveClosed);
        res.socket?.on("error", () => resolveClosed());
        req.on("close", resolveClosed);
        req.on("error", () => resolveClosed());
        resolve({
          res,
          frames,
          rawChunks,
          closed,
          isClosed: () => closedFlag,
          close: () => {
            req.destroy();
            res.destroy();
          },
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 4000, debug?: () => string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = fn();
    if (val !== undefined) return val;
    if (Date.now() > deadline) {
      throw new Error(debug ? `waitFor timed out (${debug()})` : "waitFor timed out");
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("TurnProgressHub · B0-CX-04 byte caps, monotonicity, coalescing & revocation", () => {
  it("trims a single 210,000 B Chinese frame strictly by UTF-8 bytes (<= 65,536 B) with zero U+FFFD or orphan surrogates", () => {
    const hugeChinese = "汉".repeat(70_000); // 70,000 * 3 = 210,000 UTF-8 bytes
    expect(Buffer.byteLength(hugeChinese, "utf8")).toBe(210_000);

    const direct = trimHeadToUtf8Bytes(hugeChinese, MAX_TURN_TEXT_BYTES);
    expect(direct.bytes).toBeLessThanOrEqual(MAX_TURN_TEXT_BYTES);
    expect(direct.bytes).toBe(Buffer.byteLength(direct.text, "utf8"));
    expect(direct.bytes).toBe(65_535);
    expect(direct.omittedBytes).toBe(144_465);
    expect(direct.text.includes("\uFFFD")).toBe(false);
    expect(hasOrphanSurrogate(direct.text)).toBe(false);

    const deltas: TurnProgressDeltaFrame[] = [];
    const hub = new TurnProgressHub({ coalesceMs: 0 });
    hub.onDelta((f) => deltas.push(f));

    const ok = hub.ingest(makeEvent({ delta: { kind: "text_delta", text: hugeChinese } }));
    expect(ok).toBe(true);

    const snap = hub.snapshot();
    expect(snap).toHaveLength(1);
    expect(snap[0]!.truncated).toBe(true);
    expect(snap[0]!.omittedBytes).toBe(144_465);
    expect(snap[0]!.textBytes).toBe(65_535);
    expect(Buffer.byteLength(snap[0]!.text, "utf8")).toBeLessThanOrEqual(MAX_TURN_TEXT_BYTES);
    expect(snap[0]!.text.includes("\uFFFD")).toBe(false);
    expect(hasOrphanSurrogate(snap[0]!.text)).toBe(false);

    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.textReset).toBe(true);
    expect(deltas[0]!.truncated).toBe(true);
    expect(Buffer.byteLength(deltas[0]!.text ?? "", "utf8")).toBeLessThanOrEqual(MAX_TURN_TEXT_BYTES);
    hub.close();
  });

  it("caps tool ring at 32 entries and enforces global 4 MiB cap across concurrent turns", () => {
    const hub = new TurnProgressHub({ coalesceMs: 0 });
    for (let i = 0; i < 45; i += 1) {
      hub.ingest(
        makeEvent({
          turnRunId: "run_tools",
          delta: { kind: "tool", tool: { id: `t_${i}`, name: `tool_${i}`, status: "completed" } },
        }),
      );
    }
    expect(hub.snapshot()[0]!.tools).toHaveLength(MAX_TURN_TOOLS);
    expect(hub.snapshot()[0]!.tools[0]!.id).toBe("t_13");

    // Push 90 turns * 60 KiB Chinese = ~5.4 MiB (> 4 MiB global cap!)
    const block = "中".repeat(20_000); // 60,000 bytes
    for (let i = 0; i < 90; i += 1) {
      hub.ingest(
        makeEvent({
          sessionId: `s_cap_${i}`,
          turnRunId: `run_cap_${i}`,
          attemptId: `att_cap_${i}`,
          at: Date.now() + i,
          delta: { kind: "text_delta", text: block },
        }),
      );
    }
    expect(hub.stats().totalBytes).toBeLessThanOrEqual(MAX_GLOBAL_PROGRESS_BYTES);
    for (const view of hub.snapshot()) {
      expect(Buffer.byteLength(view.text, "utf8")).toBeLessThanOrEqual(MAX_TURN_TEXT_BYTES);
      expect(view.text.includes("\uFFFD")).toBe(false);
    }
    hub.close();
  });

  it("enforces monotonic seq (dropping 20 -> 19), stale epoch/turnRunId rejection, 33ms coalescing, and instant revoke wipe", async () => {
    const deltas: TurnProgressDeltaFrame[] = [];
    const dones: TurnProgressDoneFrame[] = [];
    const hub = new TurnProgressHub({ coalesceMs: 33, finishedRetentionMs: 50 });
    hub.onDelta((f) => deltas.push(f));
    hub.onDone((f) => dones.push(f));

    expect(hub.ingest(makeEvent({ delta: { kind: "text_delta", text: "A" } }), { seq: 10 })).toBe(true);
    expect(hub.ingest(makeEvent({ delta: { kind: "text_delta", text: "B" } }), { seq: 20 })).toBe(true);
    // Out-of-order regressing seq 19 MUST be dropped!
    expect(hub.ingest(makeEvent({ delta: { kind: "text_delta", text: "STALE" } }), { seq: 19 })).toBe(false);
    // Equal seq 20 MUST be dropped!
    expect(hub.ingest(makeEvent({ delta: { kind: "text_delta", text: "DUP" } }), { seq: 20 })).toBe(false);

    // Coalescing collapses A+B into 1 frame after ~33ms.
    await new Promise((r) => setTimeout(r, 60));
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.textDelta).toBe("AB");
    expect(deltas[0]!.seq).toBe(20);

    // Revoke immediately clears server RAM and blocks late stdout chunks for that turnRunId.
    hub.revoke("s_1", { turnRunId: "run_1", reason: "revoked", minBindingEpoch: 2 });
    expect(hub.stats().totalBytes).toBe(0);
    expect(hub.snapshot()).toHaveLength(0);
    expect(dones).toHaveLength(1);
    expect(dones[0]!.reason).toBe("revoked");

    // Late stdout chunk for revoked turnRunId OR old bindingEpoch MUST be dropped!
    expect(hub.ingest(makeEvent({ turnRunId: "run_1", bindingEpoch: 1, delta: { kind: "text_delta", text: "LATE" } }))).toBe(false);
    expect(hub.ingest(makeEvent({ turnRunId: "run_2", bindingEpoch: 1, delta: { kind: "text_delta", text: "OLD_EPOCH" } }))).toBe(false);
    // New turnRunId at new bindingEpoch=2 is accepted!
    expect(hub.ingest(makeEvent({ turnRunId: "run_2", bindingEpoch: 2, delta: { kind: "text_delta", text: "NEW_OK" } }))).toBe(true);
    hub.finish("s_1", { turnRunId: "run_2", reason: "completed" });
    // Heavy payload RAM is zeroed immediately upon finish even while tombstone lingers.
    expect(hub.stats().totalBytes).toBe(0);
    await new Promise((r) => setTimeout(r, 90));
    expect(hub.stats().activeTurns).toBe(0);
    expect(hub.stats().finishedTurns).toBe(0);
    expect(hub.stats().totalBytes).toBe(0);
    hub.close();
  });

  it("B1-CX-01: keeps published snapshot watermark strictly disjoint from pending 33ms deltas across staggered clients, tool updates, and legitimate repeated text", async () => {
    const hub = new TurnProgressHub({ coalesceMs: 40 });
    const applyClient = (state: { text: string; seq: number }, frame: TurnProgressDeltaFrame) => {
      if (frame.seq <= state.seq) return;
      if (frame.textReset) state.text = frame.text ?? "";
      else if (frame.textDelta && frame.baseSeq >= state.seq) state.text += frame.textDelta;
      state.seq = frame.seq;
    };

    const clientA = { text: "", seq: 0 };
    hub.onDelta((f) => applyClient(clientA, f));

    // Step 1: ingest "已核" into pending buffer (not yet flushed -> publishedSeq is still 0).
    hub.ingest(makeEvent({ turnRunId: "run_b1cx01", delta: { kind: "text_delta", text: "已核" } }));
    // Client B connects right inside the 33ms window BEFORE first flush!
    const snapB = hub.snapshot();
    expect(snapB).toHaveLength(0);
    const clientB = { text: "", seq: 0 };
    hub.onDelta((f) => applyClient(clientB, f));

    // Ingest "三笔" into same coalesce batch, then wait for flush.
    hub.ingest(makeEvent({ turnRunId: "run_b1cx01", delta: { kind: "text_delta", text: "三笔" } }));
    await new Promise((r) => setTimeout(r, 70));
    expect(clientA.text).toBe("已核三笔");
    expect(clientB.text).toBe("已核三笔");

    // Step 2: ingest next chunk "，复核" AND connect Client C BEFORE second flush fires!
    hub.ingest(makeEvent({ turnRunId: "run_b1cx01", delta: { kind: "text_delta", text: "，复核" } }));
    const snapC = hub.snapshot();
    expect(snapC).toHaveLength(1);
    expect(snapC[0]!.text).toBe("已核三笔");
    const clientC = { text: snapC[0]!.text, seq: snapC[0]!.seq };
    hub.onDelta((f) => applyClient(clientC, f));

    await new Promise((r) => setTimeout(r, 70));
    expect(clientA.text).toBe("已核三笔，复核");
    expect(clientB.text).toBe("已核三笔，复核");
    expect(clientC.text).toBe("已核三笔，复核");

    // Step 3: tool-only update in next batch MUST NOT re-emit previous text; Client D connects mid-batch!
    hub.ingest(
      makeEvent({
        turnRunId: "run_b1cx01",
        delta: { kind: "tool", tool: { id: "t1", name: "keelbay_room", status: "running" } },
      }),
    );
    const snapD = hub.snapshot();
    const clientD = { text: snapD[0]!.text, seq: snapD[0]!.seq };
    hub.onDelta((f) => applyClient(clientD, f));
    await new Promise((r) => setTimeout(r, 70));
    expect(clientD.text).toBe("已核三笔，复核");

    // Step 4: legitimate repeated text ("已核" + "已核") MUST NOT be stripped by naive dedup!
    const dupClient = { text: "", seq: 0 };
    hub.onDelta((f) => {
      if (f.turnRunId === "run_dup") applyClient(dupClient, f);
    });
    hub.ingest(makeEvent({ turnRunId: "run_dup", sessionId: "s_2", delta: { kind: "text_delta", text: "已核" } }));
    hub.flush("run_dup");
    hub.ingest(makeEvent({ turnRunId: "run_dup", sessionId: "s_2", delta: { kind: "text_delta", text: "已核" } }));
    hub.flush("run_dup");
    expect(dupClient.text).toBe("已核已核");
    hub.close();
  });

  it("ui-check: internal global-cap trim does not pollute external opts.seq monotonicity", () => {
    const hub = new TurnProgressHub({ maxTurnTextBytes: 100, maxGlobalBytes: 120, coalesceMs: 0 });
    expect(
      hub.ingest(
        makeEvent({ sessionId: "s_a", turnRunId: "run_a", at: 1000, delta: { kind: "text_delta", text: "A".repeat(80) } }),
        { seq: 10 },
      ),
    ).toBe(true);
    // Ingesting run_b forces enforceGlobalCap() to trim run_a internally (bumping run_a.frameSeq without touching lastInputSeq).
    expect(
      hub.ingest(
        makeEvent({ sessionId: "s_b", turnRunId: "run_b", at: 2000, delta: { kind: "text_delta", text: "B".repeat(80) } }),
        { seq: 1 },
      ),
    ).toBe(true);
    // External caller's next legitimate seq=11 MUST still be accepted (never swallowed by internal trim)!
    expect(
      hub.ingest(
        makeEvent({ sessionId: "s_a", turnRunId: "run_a", at: 3000, delta: { kind: "text_delta", text: "NEXT" } }),
        { seq: 11 },
      ),
    ).toBe(true);
    // Regressing external seq=10 is still strictly rejected!
    expect(
      hub.ingest(
        makeEvent({ sessionId: "s_a", turnRunId: "run_a", at: 4000, delta: { kind: "text_delta", text: "STALE" } }),
        { seq: 10 },
      ),
    ).toBe(false);
    expect(hub.snapshot().find((v) => v.turnRunId === "run_a")?.text.endsWith("NEXT")).toBe(true);
    hub.close();
  });

  it("B1-CX-03: preserves structured tool identity across status-only updates and falls back to 'tool' only for newly created unnamed tools", () => {
    const hub = new TurnProgressHub({ coalesceMs: 0 });
    // 1. Named tool starts
    hub.ingest(
      makeEvent({
        turnRunId: "run_b1cx03",
        delta: { kind: "tool", tool: { id: "tc1", name: "keelbay_room", status: "running" } },
      }),
    );
    // 2. Subsequent status-only update (name omitted / empty) MUST preserve "keelbay_room"!
    hub.ingest(
      makeEvent({
        turnRunId: "run_b1cx03",
        delta: { kind: "tool", tool: { id: "tc1", status: "completed" } },
      }),
    );
    // 3. Brand-new unnamed tool (e.g. title-only ACP event) gets generic fallback "tool"
    hub.ingest(
      makeEvent({
        turnRunId: "run_b1cx03",
        delta: { kind: "tool", tool: { id: "tc_unstructured", status: "running" } },
      }),
    );
    // 4. Legitimate spaced + Chinese structured tool name coexists in same list
    hub.ingest(
      makeEvent({
        turnRunId: "run_b1cx03",
        delta: { kind: "tool", tool: { id: "tc_multi", name: "Search Docs 检索", status: "running" } },
      }),
    );
    hub.ingest(
      makeEvent({
        turnRunId: "run_b1cx03",
        delta: { kind: "tool", tool: { id: "tc_multi", name: "   ", status: "failed" } },
      }),
    );

    const view = hub.snapshot().find((v) => v.turnRunId === "run_b1cx03")!;
    expect(view.tools.map((t) => ({ id: t.id, name: t.name, status: t.status }))).toEqual([
      { id: "tc1", name: "keelbay_room", status: "completed" },
      { id: "tc_unstructured", name: "tool", status: "running" },
      { id: "tc_multi", name: "Search Docs 检索", status: "failed" },
    ]);
    hub.close();
  });

  it("B1-V2-05: Step 3 metadata eviction under 4 MiB global cap broadcasts turn-scoped turn_progress_done so clients retain zero zombie cards", () => {
    const dones: TurnProgressDoneFrame[] = [];
    const hub = new TurnProgressHub({ maxTurnTextBytes: 100, maxGlobalBytes: 180, coalesceMs: 0 });
    hub.onDone((f) => dones.push(f));

    // Turn A occupies ~140 bytes in tool metadata alone (cannot be shed by text trimming).
    hub.ingest(
      makeEvent({
        sessionId: "s_evict_a",
        turnRunId: "run_evict_a",
        at: 1000,
        delta: {
          kind: "tool",
          tool: { id: "t_meta_a", name: "long_structured_tool_name_alpha_01234567890123456789", status: "running" },
        },
      }),
    );
    hub.ingest(
      makeEvent({
        sessionId: "s_evict_a",
        turnRunId: "run_evict_a",
        at: 1001,
        delta: {
          kind: "tool",
          tool: { id: "t_meta_a2", name: "long_structured_tool_name_alpha_2_0123456789012345678", status: "running" },
        },
      }),
    );
    // Turn B arrives later with >100 B metadata -> pushes total over 180 B -> forces Step 3 eviction of Turn A!
    hub.ingest(
      makeEvent({
        sessionId: "s_evict_b",
        turnRunId: "run_evict_b",
        at: 2000,
        delta: {
          kind: "tool",
          tool: { id: "t_meta_b", name: "long_structured_tool_name_beta_012345678901234567890", status: "running" },
        },
      }),
    );
    hub.ingest(
      makeEvent({
        sessionId: "s_evict_b",
        turnRunId: "run_evict_b",
        at: 2001,
        delta: {
          kind: "tool",
          tool: { id: "t_meta_b2", name: "long_structured_tool_name_beta_2_01234567890123456789", status: "running" },
        },
      }),
    );

    expect(hub.stats().totalBytes).toBeLessThanOrEqual(180);
    expect(hub.snapshot().some((v) => v.turnRunId === "run_evict_a")).toBe(false);
    expect(dones.some((d) => d.turnRunId === "run_evict_a" && d.scope === "turn")).toBe(true);
    hub.close();
  });
});

describe("Dual-Lane SSE (/api/events/stream) · revocation, per-subscriber auth & backpressure", () => {
  const servers: Array<{ started: Started; home: string }> = [];

  async function launch(extra: { sseCongestionTimeoutMs?: number } = {}) {
    const home = mkdtempSync(join(tmpdir(), "keelbay-sse-"));
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    try {
      const started = await startServer(0, { seedDemo: true, ...extra });
      servers.push({ started, home });
      const ownerKey = readFileSync(ownerKeyPath(home), "utf8").trim();
      return { started, home, ownerKey };
    } finally {
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
    }
  }

  afterEach(async () => {
    while (servers.length) {
      const { started, home } = servers.pop()!;
      started.server.closeAllConnections();
      await new Promise<void>((resolve) => started.server.close(() => resolve()));
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps Lane 2 strictly free of `id:` lines while Lane 1 preserves `id: <seq>`, and enforces all revocation hooks", async () => {
    const { started, ownerKey } = await launch();
    const { runtime, port } = started;
    const headers = { Authorization: `Bearer ${ownerKey}`, Host: `127.0.0.1:${port}` };

    const sse = await openSse(port, headers);
    try {
      await waitFor(() => sse.frames.find((f) => f.event === "turn_progress_snapshot"));
      const initialSnap = sse.frames.find((f) => f.event === "turn_progress_snapshot")!;
      expect(initialSnap.id).toBeUndefined();

      // Verify Lane 1 has `id:`
      const busFrame = sse.frames.find((f) => f.event === "bus");
      expect(busFrame?.id).toBeDefined();

      // Ingest progress on s_lead (member of room_dev)
      runtime.turnProgress.ingest({
        sessionId: "s_lead",
        conversationId: "room_dev",
        turnRunId: "run_sse_1",
        attemptId: "att_sse_1",
        bindingEpoch: 1,
        deliveryConfirmed: true,
        delta: { kind: "text_delta", text: "实时进度测试" },
        at: Date.now(),
      });
      runtime.turnProgress.flush();

      const deltaFrame = await waitFor(() =>
        sse.frames.find((f) => f.event === "turn_progress" && f.data?.includes("run_sse_1")),
      );
      expect(deltaFrame.id).toBeUndefined();
      expect(JSON.parse(deltaFrame.data!).textDelta).toBe("实时进度测试");

      // Trigger rebindSession -> MUST immediately revoke & emit empty turn_progress_done WITHOUT `id:`!
      runtime.bus.rebindSession({ sessionId: "s_lead", nativeIdentity: "rebound-lead" });
      const doneFrame = await waitFor(() =>
        sse.frames.find((f) => f.event === "turn_progress_done" && f.data?.includes("run_sse_1")),
      );
      expect(doneFrame.id).toBeUndefined();
      expect(JSON.parse(doneFrame.data!)).toMatchObject({
        sessionId: "s_lead",
        turnRunId: "run_sse_1",
        reason: "revoked",
      });
      expect(runtime.turnProgress.stats().totalBytes).toBe(0);

      // Test communicationEnabled=false revocation hook on s_builder
      runtime.turnProgress.ingest({
        sessionId: "s_builder",
        conversationId: "room_dev",
        turnRunId: "run_sse_2",
        attemptId: "att_sse_2",
        bindingEpoch: 1,
        deliveryConfirmed: true,
        delta: { kind: "text_delta", text: "将被禁言撤销" },
        at: Date.now(),
      });
      runtime.turnProgress.flush();
      await waitFor(() => sse.frames.find((f) => f.event === "turn_progress" && f.data?.includes("run_sse_2")));
      await runtime.bus.setCommunicationEnabled("s_builder", false);
      const done2 = await waitFor(() =>
        sse.frames.find((f) => f.event === "turn_progress_done" && f.data?.includes("run_sse_2")),
      );
      expect(JSON.parse(done2.data!).reason).toBe("revoked");

      // Test archiveSession revocation hook on s_reviewer
      runtime.turnProgress.ingest({
        sessionId: "s_reviewer",
        conversationId: "room_dev",
        turnRunId: "run_sse_3",
        attemptId: "att_sse_3",
        bindingEpoch: 1,
        deliveryConfirmed: true,
        delta: { kind: "text_delta", text: "将被归档撤销" },
        at: Date.now(),
      });
      runtime.turnProgress.flush();
      await waitFor(() => sse.frames.find((f) => f.event === "turn_progress" && f.data?.includes("run_sse_3")));
      runtime.bus.updateSession({ sessionId: "s_reviewer", archived: true });
      const done3 = await waitFor(() =>
        sse.frames.find((f) => f.event === "turn_progress_done" && f.data?.includes("run_sse_3")),
      );
      expect(JSON.parse(done3.data!).reason).toBe("revoked");
      expect(runtime.turnProgress.stats().totalBytes).toBe(0);

      // Assert ZERO Lane 2 frames ever carried an `id:` line!
      const lane2 = sse.frames.filter((f) => f.event?.startsWith("turn_progress"));
      expect(lane2.length).toBeGreaterThanOrEqual(6);
      for (const frame of lane2) expect(frame.id).toBeUndefined();
    } finally {
      sse.close();
    }
  });

  it("enforces fail-closed per-subscriber auth when a browser owner session is revoked", async () => {
    const { started } = await launch();
    const { runtime, port } = started;
    const { code } = runtime.bindings.issue();
    const setCookie = runtime.bindings.connect(code, `http://127.0.0.1:${port}`);
    expect(setCookie).toBeTruthy();
    const cookieHeader = setCookie!.split(";")[0]!;

    const sse = await openSse(port, {
      Cookie: cookieHeader,
      "Sec-Fetch-Site": "same-origin",
      Host: `127.0.0.1:${port}`,
    });
    try {
      await waitFor(() => sse.frames.find((f) => f.event === "turn_progress_snapshot"));

      // Authorized delta arrives
      runtime.turnProgress.ingest({
        sessionId: "s_lead",
        conversationId: "room_dev",
        turnRunId: "run_auth_1",
        attemptId: "att_auth_1",
        bindingEpoch: 1,
        deliveryConfirmed: true,
        delta: { kind: "text_delta", text: "BEFORE_REVOKE" },
        at: Date.now(),
      });
      runtime.turnProgress.flush();
      await waitFor(() => sse.frames.find((f) => f.data?.includes("BEFORE_REVOKE")));

      // Revoke browser sessions -> next delta MUST NOT be delivered AND SSE stream closes!
      runtime.bindings.revokeBrowserSessions();
      runtime.turnProgress.ingest({
        sessionId: "s_lead",
        conversationId: "room_dev",
        turnRunId: "run_auth_1",
        attemptId: "att_auth_1",
        bindingEpoch: 1,
        deliveryConfirmed: true,
        delta: { kind: "text_delta", text: "AFTER_REVOKE_SECRET" },
        at: Date.now(),
      });
      runtime.turnProgress.flush();

      await sse.closed;
      expect(sse.rawChunks.join("")).not.toContain("AFTER_REVOKE_SECRET");
    } finally {
      sse.close();
    }
  });

  it("sheds only Lane 2 deltas under slow-consumer backpressure, preserves 100% of Lane 1 BusEvents, recovers via drain snapshot, and disconnects persistently stalled clients", async () => {
    // Part A uses a generous congestion timeout so slow 2-vCPU CI runners never disconnect `slow`
    // before `slow.res.resume()` completes the drain-recovery assertion; Part B launches its own
    // short-timeout server below to assert persistent stall disconnection cleanly.
    const { started, ownerKey } = await launch({ sseCongestionTimeoutMs: 15_000 });
    const { runtime, port } = started;
    const headers = { Authorization: `Bearer ${ownerKey}`, Host: `127.0.0.1:${port}` };

    // Part A: Slow consumer pauses -> congestion drops Lane 2 deltas -> resumes before timeout -> drain snapshot recovers + 0 lost Lane 1!
    const slow = await openSse(port, headers);
    try {
      await waitFor(() => slow.frames.find((f) => f.event === "turn_progress_snapshot"));
      const beforeBusSeq = runtime.bus.events.at(-1)?.seq ?? 0;

      // Pause client socket to build TCP backpressure!
      slow.res.pause();
      slow.res.socket?.pause();

      // Flood Lane 2 with 65 KiB UTF-8 frames (>64 KiB Node 24 highWaterMark, ~15 MiB total so both macOS and Linux
      // loopback TCP send+recv buffers saturate reliably) so server res.write() returns false.
      const payload65k = "汉".repeat(21_800);
      const totalPartAFrames = 240;
      for (let i = 0; i < totalPartAFrames; i += 1) {
        runtime.turnProgress.ingest({
          sessionId: "s_lead",
          conversationId: "room_dev",
          turnRunId: "run_bp_1",
          attemptId: "att_bp_1",
          bindingEpoch: 1,
          deliveryConfirmed: true,
          delta: { kind: "text_delta", text: payload65k + `_${i}` },
          at: Date.now(),
        });
        runtime.turnProgress.flush("run_bp_1");
      }

      // Interleave 3 distinct turn revocations while congested so pendingDone holds multiple entries across drain!
      for (const id of ["run_bp_done_1", "run_bp_done_2", "run_bp_done_3"]) {
        runtime.turnProgress.revoke("s_lead", { turnRunId: id, conversationId: "room_dev", reason: "interrupted" });
      }

      // Interleave 4 authoritative Lane 1 BusEvents while congested
      const sentIds: string[] = [];
      for (let k = 0; k < 4; k += 1) {
        const res = await runtime.bus.send({
          conversationId: "room_dev",
          senderId: "user",
          target: { kind: "room", id: "room_dev" },
          text: `authoritative_${k}`,
          idempotencyKey: `bp_msg_${k}`,
        });
        sentIds.push(res.message.id);
      }
      const afterBusSeq = runtime.bus.events.at(-1)!.seq;
      expect(afterBusSeq).toBeGreaterThan(beforeBusSeq);

      // Resume consumer before underlying socket so Node 24 HTTP parser drains immediately without re-pausing.
      slow.res.resume();
      slow.res.socket?.resume();

      await waitFor(
        () => {
          const receivedBus = slow.frames
            .filter((f) => f.event === "bus" && f.id)
            .map((f) => Number(f.id));
          return receivedBus.includes(afterBusSeq) ? receivedBus : undefined;
        },
        12_000,
        () =>
          `partA slowClosed=${slow.isClosed()} frames=${slow.frames.length} chunks=${slow.rawChunks.length} busSeqs=${JSON.stringify(slow.frames.filter((f) => f.event === "bus").map((f) => f.id))} want=${afterBusSeq} resPaused=${slow.res.isPaused()} sockPaused=${slow.res.socket?.isPaused()}`,
      );

      // Verify ALL Lane 1 BusEvents after beforeBusSeq arrived without a single gap!
      const busSeqs = slow.frames
        .filter((f) => f.event === "bus" && f.id && Number(f.id) > beforeBusSeq)
        .map((f) => Number(f.id));
      const expectedSeqs = runtime.bus.listEvents({ sinceSeq: beforeBusSeq }).map((e) => e.seq);
      expect(busSeqs).toEqual(expectedSeqs);

      // Verify ALL 3 queued pendingDone frames survived backpressure and arrived on drain!
      const receivedDoneIds = slow.frames
        .filter((f) => f.event === "turn_progress_done" && f.data)
        .map((f) => JSON.parse(f.data!).turnRunId);
      expect(receivedDoneIds).toEqual(expect.arrayContaining(["run_bp_done_1", "run_bp_done_2", "run_bp_done_3"]));

      // Verify Lane 2 dropped intermediate deltas (far fewer than totalPartAFrames) AND recovered with a snapshot!
      const drainSnapshots = slow.frames.filter((f) => f.event === "turn_progress_snapshot");
      const deltaCount = slow.frames.filter((f) => f.event === "turn_progress").length;
      expect(deltaCount).toBeLessThan(totalPartAFrames);
      expect(drainSnapshots.length).toBeGreaterThanOrEqual(2);
      const totalDropped = drainSnapshots.reduce((sum, f) => sum + (JSON.parse(f.data!).droppedFrames ?? 0), 0);
      expect(totalDropped).toBeGreaterThan(0);
      const lastSnap = JSON.parse(drainSnapshots.at(-1)!.data!);
      expect(lastSnap.turns[0].text.endsWith(`_${totalPartAFrames - 1}`)).toBe(true);
    } finally {
      slow.close();
    }

    // Part B: Persistently stalled consumer (> sseCongestionTimeoutMs) is proactively disconnected while healthy subscriber stays alive!
    // Launch a dedicated short-timeout server so Part A and Part B timing budgets never couple.
    const partB = await launch({ sseCongestionTimeoutMs: 1500 });
    const bStarted = partB.started;
    const bRuntime = bStarted.runtime;
    const bPort = bStarted.port;
    const bOwnerKey = partB.ownerKey;
    const bHeaders = { Authorization: `Bearer ${bOwnerKey}`, Host: `127.0.0.1:${bPort}` };
    // Use a raw TCP socket paused at the OS read layer so Node's HTTP client parser cannot keep draining the kernel buffer.
    const rawStalled = await new Promise<{ sock: ReturnType<typeof createConnection>; closed: Promise<void> }>(
      (resolve, reject) => {
        const sock = createConnection({ host: "127.0.0.1", port: bPort }, () => {
          sock.write(
            `GET /api/events/stream?since=0 HTTP/1.1\r\nHost: 127.0.0.1:${bPort}\r\nAuthorization: Bearer ${bOwnerKey}\r\n\r\n`,
          );
        });
        let seenHeader = "";
        let resolved = false;
        let resolveClosed!: () => void;
        const closed = new Promise<void>((r) => {
          resolveClosed = r;
        });
        sock.on("close", resolveClosed);
        sock.on("end", resolveClosed);
        sock.on("error", () => resolveClosed());
        sock.on("data", (chunk: Buffer) => {
          if (resolved) return;
          seenHeader += chunk.toString("utf8");
          if (seenHeader.includes("turn_progress_snapshot")) {
            resolved = true;
            sock.pause();
            resolve({ sock, closed });
          }
        });
        sock.once("error", (err) => {
          if (!resolved) reject(err);
        });
      },
    );
    const healthy = await openSse(bPort, bHeaders);
    try {
      await waitFor(() => healthy.frames.find((f) => f.event === "turn_progress_snapshot"));
      const activeConns = () =>
        new Promise<number>((resolve, reject) =>
          bStarted.server.getConnections((err, count) => (err ? reject(err) : resolve(count))),
        );
      expect(await activeConns()).toBeGreaterThanOrEqual(2);

      // Saturate loopback kernel TCP buffers (up to ~16 MiB on Linux) while rawStalled is paused, then let congestion timer (1500ms) drop it.
      const payload60k = "测".repeat(20_000);
      const deadline = Date.now() + 12_000;
      let i = 0;
      let droppedByServer = false;
      while (Date.now() < deadline) {
        if ((await activeConns()) <= 1) {
          droppedByServer = true;
          break;
        }
        for (let b = 0; b < 16; b += 1) {
          bRuntime.turnProgress.ingest({
            sessionId: "s_lead",
            conversationId: "room_dev",
            turnRunId: "run_stall_1",
            attemptId: "att_stall_1",
            bindingEpoch: 1,
            deliveryConfirmed: true,
            delta: { kind: "text_delta", text: payload60k + `_${i++}` },
            at: Date.now(),
          });
          bRuntime.turnProgress.flush("run_stall_1");
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(droppedByServer).toBe(true);
      // Resume client socket so libuv reads the TCP FIN/RST sent by the server and closes cleanly.
      rawStalled.sock.resume();
      await Promise.race([
        rawStalled.closed,
        new Promise((_, reject) => setTimeout(() => reject(new Error("stalled client did not close after resume")), 2000)),
      ]);

      // Healthy subscriber still receives subsequent events!
      bRuntime.turnProgress.ingest({
        sessionId: "s_lead",
        conversationId: "room_dev",
        turnRunId: "run_stall_1",
        attemptId: "att_stall_1",
        bindingEpoch: 1,
        deliveryConfirmed: true,
        delta: { kind: "text_delta", text: "HEALTHY_STILL_ALIVE" },
        at: Date.now(),
      });
      bRuntime.turnProgress.flush("run_stall_1");
      await waitFor(() => healthy.frames.find((f) => f.data?.includes("HEALTHY_STILL_ALIVE")));
    } finally {
      rawStalled.sock.destroy();
      healthy.close();
    }
  });

  it("B1-V2-01: unifies canStreamTurn (membershipEpoch + read permission), keeps leaveRoom O(1) across 48 historical submitted deliveries, and blocks pre-first-chunk leave + since_join rejoin", async () => {
    const { started, ownerKey } = await launch();
    const { runtime, port } = started;
    const headers = { Authorization: `Bearer ${ownerKey}`, Host: `127.0.0.1:${port}` };

    // Verify canStreamTurn checks membershipEpoch AND read permission
    expect(
      runtime.canStreamTurn({ sessionId: "s_lead", conversationId: "room_dev", bindingEpoch: 1, membershipEpoch: 1 }),
    ).toBe(true);
    expect(
      runtime.canStreamTurn({ sessionId: "s_lead", conversationId: "room_dev", bindingEpoch: 1, membershipEpoch: 99 }),
    ).toBe(false);

    // Seed 48 historical `submitted` deliveries for s_lead in room_dev (simulating busy long-lived room history!)
    for (let i = 0; i < 48; i += 1) {
      const sent = await runtime.bus.send({
        conversationId: "room_dev",
        senderId: "user",
        target: { kind: "participant", id: "p_lead" },
        text: `Historical delivery ${i}`,
        idempotencyKey: `b1_v2_01_hist_${i}`,
      });
      const d = sent.deliveries[0]!;
      d.submissionId = `hist_sub_${i}`;
      d.state = "submitted";
    }

    const doneEvents: TurnProgressDoneFrame[] = [];
    const unsubDone = runtime.turnProgress.onDone((f) => doneEvents.push(f));
    const sse = await openSse(port, headers);
    try {
      await waitFor(() => sse.frames.find((f) => f.event === "turn_progress_snapshot"));

      // Case A: 48 historical submitted deliveries + 0 truly active turns -> leaveRoom MUST emit 0 done frames & 0 tombstones!
      const revokedBefore = runtime.turnProgress.stats().revokedTracked;
      await runtime.bus.leaveRoom({ conversationId: "room_dev", participantId: "p_lead" });
      expect(doneEvents).toHaveLength(0);
      expect(runtime.turnProgress.stats().revokedTracked).toBe(revokedBefore);

      // Rejoin with since_join (membershipEpoch 1 -> 2)
      await runtime.bus.joinRoom({ conversationId: "room_dev", participantId: "p_lead", historyScope: "since_join" });

      // Late stdout carrying old membershipEpoch=1 MUST be rejected by canStreamTurn!
      const rejectedOldEpoch = runtime.turnProgress.ingest({
        sessionId: "s_lead",
        conversationId: "room_dev",
        turnRunId: "other_old_epoch_run",
        attemptId: "att_old_epoch",
        bindingEpoch: 1,
        membershipEpoch: 1,
        deliveryConfirmed: true,
        delta: { kind: "text_delta", text: "OLD_MEMBERSHIP_EPOCH_SECRET" },
        at: Date.now(),
      });
      expect(rejectedOldEpoch).toBe(false);

      // Case B: 48 historical deliveries + 1 truly in-flight native adapter turn (BEFORE first stdout enters hub!)
      // Stub activeTurnRunId on the first native adapter to represent 1 real running child process for (s_lead, room_dev).
      const adapter0 = runtime.native[0]!;
      const origActiveTurnRunId = adapter0.activeTurnRunId.bind(adapter0);
      let activePreStdoutRunId: string | undefined = "run_pre_first_stdout_1";
      adapter0.activeTurnRunId = (sid, convId) =>
        sid === "s_lead" && convId === "room_dev" ? activePreStdoutRunId : origActiveTurnRunId(sid, convId);
      try {
        await runtime.bus.leaveRoom({ conversationId: "room_dev", participantId: "p_lead" });
      } finally {
        activePreStdoutRunId = undefined;
        adapter0.activeTurnRunId = origActiveTurnRunId;
      }
      // Strictly O(1): ONLY the 1 truly active turn was revoked (never the 48 historical deliveries)!
      expect(doneEvents).toHaveLength(1);
      expect(doneEvents[0]!.turnRunId).toBe("run_pre_first_stdout_1");
      expect(runtime.turnProgress.stats().revokedTracked).toBe(revokedBefore + 1);

      // Rejoin with since_join (membershipEpoch 2 -> 3): pre-leave turnRunId stays blocked EVEN if membershipEpoch omitted!
      await runtime.bus.joinRoom({ conversationId: "room_dev", participantId: "p_lead", historyScope: "since_join" });
      const acceptedPreLeave = runtime.turnProgress.ingest({
        sessionId: "s_lead",
        conversationId: "room_dev",
        turnRunId: "run_pre_first_stdout_1",
        attemptId: "att_pre_first_stdout_1",
        bindingEpoch: 1,
        deliveryConfirmed: true,
        delta: { kind: "text_delta", text: "RESURRECTED_PRE_LEAVE_SECRET" },
        at: Date.now(),
      });
      runtime.turnProgress.flush();
      expect(acceptedPreLeave).toBe(false);
      expect(runtime.turnProgress.snapshot()).toHaveLength(0);

      // Brand-new turn under new membershipEpoch=3 is allowed!
      const acceptedNew = runtime.turnProgress.ingest({
        sessionId: "s_lead",
        conversationId: "room_dev",
        turnRunId: "run_post_rejoin_3",
        attemptId: "att_post_rejoin_3",
        bindingEpoch: 1,
        membershipEpoch: 3,
        deliveryConfirmed: true,
        delta: { kind: "text_delta", text: "NEW_EPOCH_3_OK" },
        at: Date.now(),
      });
      runtime.turnProgress.flush();
      expect(acceptedNew).toBe(true);
      await waitFor(() => sse.frames.find((f) => f.data?.includes("NEW_EPOCH_3_OK")));
      expect(sse.rawChunks.join("")).not.toContain("RESURRECTED_PRE_LEAVE_SECRET");
      expect(sse.rawChunks.join("")).not.toContain("OLD_MEMBERSHIP_EPOCH_SECRET");

      // Stripping read permission from room membership MUST fail canStreamTurn closed!
      const member = runtime.bus.memberships.find(
        (m) => m.conversationId === "room_dev" && m.participantId === "p_lead" && !m.leftAt,
      )!;
      member.permissions = ["write"];
      expect(
        runtime.canStreamTurn({ sessionId: "s_lead", conversationId: "room_dev", bindingEpoch: 1, membershipEpoch: 3 }),
      ).toBe(false);
    } finally {
      unsubDone();
      sse.close();
    }
  });

  it("B1-V2-02: cancelling queued deliveries without submissionId (peer, same-room, or DM) never revokes an active turn, while disabling communication revokes immediately", async () => {
    const { started, ownerKey } = await launch();
    const { runtime, port } = started;
    const headers = { Authorization: `Bearer ${ownerKey}`, Host: `127.0.0.1:${port}` };

    const dmConv = runtime.bus.ensureDirectConversation("s_lead");
    const sse = await openSse(port, headers);
    try {
      await waitFor(() => sse.frames.find((f) => f.event === "turn_progress_snapshot"));

      // Turn #1 is actively streaming on s_lead in room_dev (mark execution running so subsequent deliveries queue!)
      runtime.bus.setSessionExecution("s_lead", "running");
      runtime.bus.setSessionExecution("s_builder", "running");
      runtime.turnProgress.ingest({
        sessionId: "s_lead",
        conversationId: "room_dev",
        turnRunId: "run_active_1",
        attemptId: "att_active_1",
        bindingEpoch: 1,
        deliveryConfirmed: true,
        delta: { kind: "text_delta", text: "A" },
        at: Date.now(),
      });
      runtime.turnProgress.flush("run_active_1");
      await waitFor(() => sse.frames.find((f) => f.event === "turn_progress" && f.data?.includes("run_active_1")));

      // 1) Cancel another member's (s_builder) queued delivery
      const qOther = await runtime.bus.send({
        conversationId: "room_dev",
        senderId: "user",
        target: { kind: "participant", id: "p_builder" },
        text: "Queued for builder",
        idempotencyKey: "b1_v2_02_q_other",
      });
      runtime.bus.cancelDelivery({ deliveryId: qOther.deliveries[0]!.id, actorId: "user" });

      // 2) Cancel s_lead's own queued delivery in the SAME room (submissionId === undefined)
      const qSameRoom = await runtime.bus.send({
        conversationId: "room_dev",
        senderId: "user",
        target: { kind: "participant", id: "p_lead" },
        text: "Queued for lead same room",
        idempotencyKey: "b1_v2_02_q_same",
      });
      expect(qSameRoom.deliveries[0]!.submissionId).toBeUndefined();
      runtime.bus.cancelDelivery({ deliveryId: qSameRoom.deliveries[0]!.id, actorId: "user" });

      // 3) Cancel s_lead's own queued delivery in DM (submissionId === undefined)
      const qDm = await runtime.bus.send({
        conversationId: dmConv.id,
        senderId: "user",
        target: { kind: "participant", id: "p_lead" },
        text: "Queued for lead DM",
        idempotencyKey: "b1_v2_02_q_dm",
      });
      expect(qDm.deliveries[0]!.submissionId).toBeUndefined();
      runtime.bus.cancelDelivery({ deliveryId: qDm.deliveries[0]!.id, actorId: "user" });

      // Turn #1 MUST STILL BE ACTIVE and accept "B" -> full text "AB"!
      const acceptedB = runtime.turnProgress.ingest({
        sessionId: "s_lead",
        conversationId: "room_dev",
        turnRunId: "run_active_1",
        attemptId: "att_active_1",
        bindingEpoch: 1,
        deliveryConfirmed: true,
        delta: { kind: "text_delta", text: "B" },
        at: Date.now(),
      });
      runtime.turnProgress.flush("run_active_1");
      expect(acceptedB).toBe(true);
      expect(runtime.turnProgress.snapshot().find((v) => v.turnRunId === "run_active_1")?.text).toBe("AB");
      expect(sse.frames.some((f) => f.event === "turn_progress_done" && f.data?.includes("run_active_1"))).toBe(false);

      // 4) Direct communication revocation MUST immediately emit session-scoped turn_progress_done(revoked)!
      await runtime.bus.setCommunicationEnabled("s_lead", false);
      const revDone = await waitFor(() =>
        sse.frames.find((f) => f.event === "turn_progress_done" && f.data?.includes("run_active_1")),
      );
      expect(JSON.parse(revDone.data!)).toMatchObject({
        sessionId: "s_lead",
        turnRunId: "run_active_1",
        reason: "revoked",
        scope: "session",
      });
      expect(runtime.turnProgress.stats().totalBytes).toBe(0);
    } finally {
      sse.close();
    }
  });

  it("Lane 1 (writeBus) enforces bounded backpressure under slow-socket BusEvent floods and replays losslessly via Last-Event-ID", async () => {
    const floodHome = mkdtempSync(join(tmpdir(), "keelbay-sse-lane1-bp-"));
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = floodHome;
    const floodServer = await startServer(0, {
      seedDemo: true,
      native: () => [],
      // Keep congestion timer very long (60s) so ONLY Lane 1 pending/byte limits trigger disconnect!
      sseCongestionTimeoutMs: 60_000,
      sseLane1MaxPendingEvents: 16,
      sseLane1MaxBufferBytes: 256 * 1024,
    });
    const fPort = floodServer.port;
    const fRuntime = floodServer.runtime;
    const fOwnerKey = readFileSync(ownerKeyPath(floodHome), "utf8").trim();
    const fHeaders = { Authorization: `Bearer ${fOwnerKey}` };
    try {
      const rawSlow = await new Promise<{
        sock: ReturnType<typeof createConnection>;
        closed: Promise<void>;
        lastSeq: number;
      }>((resolve, reject) => {
        const sock = createConnection({ host: "127.0.0.1", port: fPort }, () => {
          sock.write(
            `GET /api/events/stream?since=0 HTTP/1.1\r\nHost: 127.0.0.1:${fPort}\r\nAuthorization: Bearer ${fOwnerKey}\r\n\r\n`,
          );
        });
        let seen = "";
        let resolved = false;
        let resolveClosed!: () => void;
        const closed = new Promise<void>((r) => {
          resolveClosed = r;
        });
        sock.on("close", resolveClosed);
        sock.on("end", resolveClosed);
        sock.on("error", () => resolveClosed());
        sock.on("data", (chunk: Buffer) => {
          if (resolved) return;
          seen += chunk.toString("utf8");
          if (seen.includes("turn_progress_snapshot")) {
            resolved = true;
            sock.pause();
            const ids = [...seen.matchAll(/^id:\s*(\d+)\s*$/gm)].map((m) => Number(m[1]));
            const lastSeq = ids.length ? Math.max(...ids) : 0;
            resolve({ sock, closed, lastSeq });
          }
        });
        sock.once("error", (err) => {
          if (!resolved) reject(err);
        });
      });

      const healthy = await openSse(fPort, fHeaders, "/api/events/stream?since=0", { retainLane2Payloads: false });
      const activeConns = () =>
        new Promise<number>((resolve, reject) =>
          floodServer.server.getConnections((err, count) => (err ? reject(err) : resolve(count))),
        );
      try {
        await waitFor(() => healthy.frames.find((f) => f.event === "turn_progress_snapshot"));
        expect(await activeConns()).toBeGreaterThanOrEqual(2);

        const emittedSeqs: number[] = [];
        const unsubTrack = fRuntime.bus.onEvent((ev) => emittedSeqs.push(ev.seq));
        let disconnectedSlow = false;
        let heapBefore = 0;
        try {
          // 1) Fill loopback TCP kernel send/recv buffer (~2.6-4 MiB across Linux & macOS) so paused `rawSlow`
          //    enters `congested = true` while yielding every 2 frames (~120 KiB < 256 KiB) so `healthy` drains
          //    cleanly.
          const pad60k = "测".repeat(20_000);
          for (let batch = 0; batch < 45; batch += 1) {
            for (let j = 0; j < 2; j += 1) {
              fRuntime.turnProgress.ingest({
                sessionId: "s_lead",
                conversationId: "room_dev",
                turnRunId: "run_l1_fill",
                attemptId: "att_l1_fill",
                bindingEpoch: 1,
                deliveryConfirmed: true,
                delta: { kind: "text_delta", text: pad60k + `_${batch}_${j}` },
                at: Date.now(),
              });
              fRuntime.turnProgress.flush("run_l1_fill");
            }
            await new Promise((r) => setTimeout(r, 4));
          }
          // Let `healthy` finish draining its final 120 KiB batch before authoritative BusEvents arrive.
          await new Promise((r) => setTimeout(r, 30));
          // Still connected prior to BusEvent flood (timer is 60s!).
          expect(await activeConns()).toBeGreaterThanOrEqual(2);

          // Sample heap right before the Lane 1 flood so we strictly bound Lane 1 backpressure memory growth
          // without counting Step 1's intentional loopback-saturation churn in the same process.
          heapBefore = process.memoryUsage().heapUsed;

          // 2) Flood pure authoritative Lane 1 BusEvents while congested -> trips `sseLane1MaxPendingEvents: 16`!
          for (let i = 0; i < 64; i += 1) {
            await fRuntime.bus.send({
              conversationId: "room_dev",
              senderId: "user",
              target: { kind: "room", id: "room_dev" },
              text: `Lane1 authoritative flood #${i}`,
              idempotencyKey: `l1_flood_${i}`,
              source: "user",
            });
            if ((await activeConns()) <= 1) {
              disconnectedSlow = true;
              break;
            }
          }
        } finally {
          unsubTrack();
        }
        expect(disconnectedSlow).toBe(true);
        const heapDeltaMiB = (process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024);
        expect(heapDeltaMiB).toBeLessThan(64);
        // Guard against onDrain -> 65 KiB turn_progress_snapshot -> armBackpressure livelock storms:
        // when droppedFrames === 0 after an initial or recovery snapshot, drain MUST converge immediately.
        const healthySnapshots = healthy.frames.filter((f) => f.event === "turn_progress_snapshot").length;
        expect(healthySnapshots).toBeLessThanOrEqual(95);

        // Resume slow socket so TCP FIN/RST completes cleanly.
        rawSlow.sock.resume();
        await Promise.race([
          rawSlow.closed,
          new Promise((_, reject) => setTimeout(() => reject(new Error("Lane 1 slow client did not close")), 2000)),
        ]);

        // Emit one final authoritative event after slow client dropped.
        const postDrop = await fRuntime.bus.send({
          conversationId: "room_dev",
          senderId: "user",
          target: { kind: "room", id: "room_dev" },
          text: "Post-disconnect authoritative event",
          idempotencyKey: "l1_flood_final",
          source: "user",
        });
        const finalSeq = fRuntime.bus.events.at(-1)!.seq;
        expect(postDrop.message.id).toBeTruthy();

        // Healthy subscriber stayed alive and received all events through finalSeq!
        await waitFor(
          () =>
            healthy.frames.some((f) => f.event === "bus" && Number(f.id) === finalSeq) ? true : undefined,
          12_000,
          () =>
            `lane1 healthyClosed=${healthy.isClosed()} frames=${healthy.frames.length} chunks=${healthy.rawChunks.length} lastBus=${healthy.frames.filter((f) => f.event === "bus").at(-1)?.id} want=${finalSeq}`,
        );

        // Slow client reconnects using `Last-Event-ID: rawSlow.lastSeq` -> receives EVERY single authoritative BusEvent losslessly!
        const reconnected = await openSse(fPort, {
          ...fHeaders,
          "Last-Event-ID": String(rawSlow.lastSeq),
        });
        try {
          await waitFor(
            () =>
              reconnected.frames.some((f) => f.event === "bus" && Number(f.id) === finalSeq) ? true : undefined,
            12_000,
          );
          const replayedSeqs = reconnected.frames
            .filter((f) => f.event === "bus" && f.id)
            .map((f) => Number(f.id));
          const expectedReplay = fRuntime.bus
            .listEvents({ sinceSeq: rawSlow.lastSeq })
            .map((e) => e.seq);
          expect(replayedSeqs).toEqual(expectedReplay);
          expect(replayedSeqs.length).toBeGreaterThanOrEqual(emittedSeqs.length);
          expect(replayedSeqs.at(-1)).toBe(finalSeq);
        } finally {
          reconnected.close();
        }
      } finally {
        healthy.close();
        rawSlow.sock.destroy();
      }
    } finally {
      floodServer.server.closeAllConnections();
      await new Promise((r) => floodServer.server.close(r));
      fRuntime.modules.close();
      fRuntime.store.close();
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
      rmSync(floodHome, { recursive: true, force: true });
    }
  });

  it("P1-PG-C1-05: healthy lagging client reconnecting >600 events behind catches up losslessly across drain cycles without TCP-RST", async () => {
    const catchupHome = mkdtempSync(join(tmpdir(), "keelbay-sse-lane1-catchup-"));
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = catchupHome;
    const catchupServer = await startServer(0, {
      seedDemo: true,
      native: () => [],
      // Intentionally tiny Lane 1 live queue (16!) while pre-seeding >650 events so any synchronous
      // catchup-through-writeBus implementation would instantaneously RST the healthy client!
      sseCongestionTimeoutMs: 15_000,
      sseLane1MaxPendingEvents: 16,
      sseLane1MaxBufferBytes: 256 * 1024,
    });
    const cPort = catchupServer.port;
    const cRuntime = catchupServer.runtime;
    const cOwnerKey = readFileSync(ownerKeyPath(catchupHome), "utf8").trim();
    const cHeaders = { Authorization: `Bearer ${cOwnerKey}` };
    try {
      const startSeq = cRuntime.bus.events.at(-1)?.seq ?? 0;
      // Seed 650+ authoritative BusEvents BEFORE connecting the lagging healthy client!
      for (let i = 0; i < 650; i += 1) {
        cRuntime.bus.moduleChanged("catchup_probe", `ent_${i}`, "room_dev");
      }
      const seededEndSeq = cRuntime.bus.events.at(-1)!.seq;
      expect(seededEndSeq - startSeq).toBeGreaterThanOrEqual(650);

      // Healthy client reconnects with `Last-Event-ID: startSeq` (650+ events behind, >> maxPending=16!).
      const client = await openSse(cPort, {
        ...cHeaders,
        "Last-Event-ID": String(startSeq),
      });
      try {
        // Emit 5 live authoritative events concurrently right after connect to prove seamless catchup -> live transition!
        for (let j = 0; j < 5; j += 1) {
          cRuntime.bus.moduleChanged("catchup_live", `live_${j}`, "room_dev");
        }
        const finalSeq = cRuntime.bus.events.at(-1)!.seq;

        await waitFor(
          () =>
            client.frames.some((f) => f.event === "bus" && Number(f.id) === finalSeq) &&
            client.frames.some((f) => f.event === "turn_progress_snapshot")
              ? true
              : undefined,
          5000,
        );

        const receivedSeqs = client.frames
          .filter((f) => f.event === "bus" && f.id)
          .map((f) => Number(f.id));
        const expectedSeqs = cRuntime.bus.listEvents({ sinceSeq: startSeq }).map((e) => e.seq);
        expect(receivedSeqs).toEqual(expectedSeqs);
        expect(receivedSeqs.length).toBeGreaterThanOrEqual(655);

        // Live-only subscriber passing `since=MAX_SAFE_INTEGER` (as in `scripts/bench.ts`) MUST receive live BusEvents!
        const liveOnly = await openSse(cPort, cHeaders, `/api/events/stream?since=${Number.MAX_SAFE_INTEGER}`);
        try {
          await waitFor(() => liveOnly.frames.find((f) => f.event === "turn_progress_snapshot"), 3000);
          cRuntime.bus.moduleChanged("live_only_probe", "ent_live_1", "room_dev");
          const liveSeq = cRuntime.bus.events.at(-1)!.seq;
          await waitFor(
            () => (liveOnly.frames.some((f) => f.event === "bus" && Number(f.id) === liveSeq) ? true : undefined),
            3000,
          );
          expect(liveOnly.frames.filter((f) => f.event === "bus").map((f) => Number(f.id))).toContain(liveSeq);
        } finally {
          liveOnly.close();
        }
      } finally {
        client.close();
      }
    } finally {
      catchupServer.server.closeAllConnections();
      await new Promise((r) => catchupServer.server.close(r));
      cRuntime.modules.close();
      cRuntime.store.close();
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
      rmSync(catchupHome, { recursive: true, force: true });
    }
  });

  it("MCA-PG-C1V2-05: drops revoked pendingDone frames on SSE drain while still delivering legitimate active-session turn_progress_done", async () => {
    const { started, ownerKey } = await launch({ sseCongestionTimeoutMs: 15_000 });
    const { runtime, port } = started;

    // Open a raw TCP SSE connection so we can deterministically pause reading -> induce backpressure ->
    // enqueue completed turn into `pendingDone` -> revoke via `leaveRoom` -> resume & drain!
    const raw = await new Promise<{
      sock: ReturnType<typeof createConnection>;
      getBody: () => string;
    }>((resolve, reject) => {
      const sock = createConnection(port, "127.0.0.1");
      let buf = "";
      let ready = false;
      sock.on("error", (err) => {
        if (!ready) reject(err);
      });
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (!ready && buf.includes("event: turn_progress_snapshot")) {
          ready = true;
          resolve({ sock, getBody: () => buf });
        }
      });
      sock.once("connect", () => {
        sock.write(
          `GET /api/events/stream?since=${Number.MAX_SAFE_INTEGER} HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${port}\r\n` +
            `Authorization: Bearer ${ownerKey}\r\n` +
            `Accept: text/event-stream\r\n\r\n`,
        );
      });
    });

    try {
      // 1) Pause TCP reads and genuinely saturate the OS kernel loopback send/recv buffer (~2.6-4 MiB across
      //    macOS & Linux) by yielding between 60 KiB batches so chunks flush into the kernel until TCP backpressure
      //    holds `congested === true` without relying on artificial drain loops.
      raw.sock.pause();
      const bigChunk = "B".repeat(60 * 1024);
      for (let batch = 0; batch < 48; batch += 1) {
        for (let j = 0; j < 2; j += 1) {
          runtime.turnProgress.ingest({
            sessionId: "s_builder",
            conversationId: "room_dev",
            turnRunId: "run_saturate_bp",
            attemptId: "att_saturate_bp",
            bindingEpoch: 1,
            deliveryConfirmed: true,
            delta: { kind: "text_delta", text: bigChunk + `_${batch}_${j}` },
            at: Date.now() + batch * 2 + j,
          });
          runtime.turnProgress.flush("run_saturate_bp");
        }
        await new Promise((r) => setTimeout(r, 4));
      }
      // Emit extra deltas once the kernel buffer is full so `droppedFrames > 0` is guaranteed while congested.
      for (let i = 0; i < 8; i += 1) {
        runtime.turnProgress.ingest({
          sessionId: "s_builder",
          conversationId: "room_dev",
          turnRunId: "run_saturate_bp",
          attemptId: "att_saturate_bp",
          bindingEpoch: 1,
          deliveryConfirmed: true,
          delta: { kind: "text_delta", text: `drop_marker_${i}` },
          at: Date.now() + 200 + i,
        });
        runtime.turnProgress.flush("run_saturate_bp");
      }
      await new Promise((r) => setTimeout(r, 20));

      // 2) While congested, ingest + complete BOTH:
      //    - `run_completed_leak` on `s_lead` (about to be revoked BEFORE drain!)
      //    - `run_legit_done` on `s_builder` (stays authorized through drain!)
      runtime.turnProgress.ingest({
        sessionId: "s_lead",
        conversationId: "room_dev",
        turnRunId: "run_completed_leak",
        attemptId: "att_completed_leak",
        bindingEpoch: 1,
        deliveryConfirmed: true,
        delta: { kind: "text_delta", text: "pre-revoke work" },
        at: Date.now(),
      });
      runtime.turnProgress.finish("s_lead", { turnRunId: "run_completed_leak", reason: "completed" });

      runtime.turnProgress.ingest({
        sessionId: "s_builder",
        conversationId: "room_dev",
        turnRunId: "run_legit_done",
        attemptId: "att_legit_done",
        bindingEpoch: 1,
        deliveryConfirmed: true,
        delta: { kind: "text_delta", text: "legit active work" },
        at: Date.now(),
      });
      runtime.turnProgress.finish("s_builder", { turnRunId: "run_legit_done", reason: "completed" });

      // 3) Revoke `s_lead` from `room_dev` BEFORE resuming the socket (`drain` has NOT fired yet!).
      await runtime.bus.leaveRoom({ conversationId: "room_dev", participantId: "p_lead" });

      // 4) Resume socket -> `drain` fires `pumpPendingAndSnapshot()`.
      raw.sock.resume();
      await waitFor(
        () => (raw.getBody().includes("run_legit_done") ? true : undefined),
        5000,
      );
      // Wait for trailing `turn_progress_snapshot` (including `"droppedFrames":`) after `run_legit_done`.
      await waitFor(() => {
        const b = raw.getBody();
        const idx = b.indexOf("run_legit_done");
        const snapIdx = idx >= 0 ? b.indexOf("event: turn_progress_snapshot", idx) : -1;
        return snapIdx >= 0 && /"droppedFrames":\d+/.test(b.slice(snapIdx)) ? true : undefined;
      }, 3000);

      const body = raw.getBody();
      // Prove genuine backpressure occurred (`droppedFrames > 0` in post-drain recovery snapshot)!
      const postDoneTail = body.slice(body.indexOf("run_legit_done"));
      const droppedMatches = [...postDoneTail.matchAll(/"droppedFrames":(\d+)/g)].map((m) => Number(m[1]));
      expect(droppedMatches.some((n) => n > 0)).toBe(true);
      // Legitimate active-session done frame MUST still arrive!
      expect(body).toContain('"turnRunId":"run_legit_done"');
      // Revoked `run_completed_leak` MUST NEVER leak `turn_progress_done` (or sessionId/turnRunId) post-revocation!
      expect(body).not.toContain("run_completed_leak");
      expect(body).not.toContain("att_completed_leak");
    } finally {
      raw.sock.destroy();
    }
  });
});
