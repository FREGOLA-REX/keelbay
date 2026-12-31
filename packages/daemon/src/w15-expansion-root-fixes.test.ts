/**
 * Wave 15 Expansion Root-Fix Closure Tests:
 * - W15-DEFECT-01 [P1]: Permanent listener & timer leak when initial SSE write fails (`server-sse.ts`)
 * - W15-DEFECT-02 [P2]: Revoked/expired congested TCP SSE socket lingers indefinitely (`server-sse.ts`)
 * - W15-OBS-P3-01 [P3]: `scopedToolServer()` rejects duplicate tool names fail-closed (`packages/mcp/src/scoped.ts`)
 * - W15-OBS-P3-02 [P3]: Bounded `pendingDone` cap aligned with Lane 1 + recovery snapshot (`server-sse.ts`)
 * - W15-OBS-P3-03 [P3]: 32-bit `setTimeout` overflow clamp + re-arm on long-lived SSE `expires` (`server-sse.ts`)
 * - W15-OBS-P3-04 [P3]: `SqliteSnapshotStore.command()` rejects non-async Promise/thenable returns with rollback
 * - W15-OBS-P3-05 [P3]: `transportOnly` requires non-empty `dirty.events` so keyed mutations without Delivery* events persist
 * - W15-OBS-P3-06 [P3]: Background probe settlement preserves exact `capture_disabled` reason & `rejection` code
 */
import { EventEmitter } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { MemoryBus } from "@keelbay/core";
import { SqliteSnapshotStore } from "@keelbay/core/node";
import { scopedToolServer } from "@keelbay/mcp";
import { createRuntime } from "./runtime.js";
import { streamEvents } from "./server-sse.js";
import { Rejected } from "./modules/host-contract.js";
import { defaultModelBindings } from "./modules/learning/model-roles.js";
import type { Background } from "./modules/learning/background.js";

const tempDirs: string[] = [];
function makeTempHome(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Keelbay Wave 15 Expansion Root-Fix Closure (release-candidate)", () => {
  it("W15-DEFECT-01 [P1]: failed/destroyed initial SSE write or pre-expired stream leaks zero listeners and zero timers", () => {
    const home = makeTempHome("keelbay-v18-sse-leak-");
    const runtime = createRuntime({ home });
    try {
      const counts = () => ({
        bus: (runtime.bus as unknown as { listeners: Set<unknown> }).listeners.size,
        revoke: (runtime.bindings as unknown as { browserRevokeListeners: Set<unknown> }).browserRevokeListeners.size,
        delta: (runtime.turnProgress as unknown as { deltaListeners: Set<unknown> }).deltaListeners.size,
        done: (runtime.turnProgress as unknown as { doneListeners: Set<unknown> }).doneListeners.size,
      });
      const before = counts();

      // Case A: res already destroyed before initial safeWrite(": connected\n\n")
      const makeFakeRes = (mode: "destroyed" | "throw" | "ok") => {
        const res = new EventEmitter() as unknown as http.ServerResponse & {
          destroyed: boolean;
          writableEnded: boolean;
          writableLength: number;
        };
        res.destroyed = mode === "destroyed";
        res.writableEnded = false;
        res.writableLength = 0;
        const bag = res as unknown as Record<string, unknown>;
        bag.setHeader = () => {};
        bag.writeHead = () => {};
        bag.flushHeaders = () => {};
        bag.write = () => {
          if (mode === "throw") throw new Error("ECONNRESET");
          return true;
        };
        bag.end = () => { res.writableEnded = true; return res; };
        bag.destroy = () => { res.destroyed = true; return res; };
        return res;
      };

      const reqA = new EventEmitter() as unknown as http.IncomingMessage;
      reqA.headers = {};
      streamEvents(reqA, makeFakeRes("destroyed"), runtime, 0, Date.now() + 60_000);
      expect(counts()).toEqual(before);

      // Case B: res.write throws synchronously on ": connected\n\n"
      const reqB = new EventEmitter() as unknown as http.IncomingMessage;
      reqB.headers = {};
      streamEvents(reqB, makeFakeRes("throw"), runtime, 0, Date.now() + 60_000);
      expect(counts()).toEqual(before);

      // Case C: expires <= Date.now() immediately disconnects inside armExpiry() before attaching subscriptions
      const reqC = new EventEmitter() as unknown as http.IncomingMessage;
      reqC.headers = {};
      const resC = makeFakeRes("ok");
      streamEvents(reqC, resC, runtime, 0, Date.now() - 1000);
      expect(resC.destroyed).toBe(true);
      expect(counts()).toEqual(before);
    } finally {
      runtime.store.close();
    }
  });

  it("W15-DEFECT-02 [P2]: revoking a TCP-congested SSE subscriber immediately destroys res and socket without lingering", async () => {
    const home = makeTempHome("keelbay-v18-sse-linger-");
    const runtime = createRuntime({ home });
    let serverRes: http.ServerResponse | undefined;
    let serverSocket: net.Socket | undefined;
    const srv = http.createServer((req, res) => {
      serverRes = res;
      serverSocket = req.socket;
      streamEvents(req, res, runtime, 0, Date.now() + 60_000, {
        congestionTimeoutMs: 5_000,
        lane1MaxPendingEvents: 100_000,
        lane1MaxBufferBytes: 64 * 1024 * 1024,
        heartbeatIntervalMs: 60_000,
      });
    });

    const { code } = runtime.bindings.issue();
    const cookieHeader = runtime.bindings.connect(code, "http://127.0.0.1")!;
    const cookiePair = cookieHeader.split(";")[0]!;

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as net.AddressInfo).port;
    let clientSock: net.Socket | undefined;
    try {
      clientSock = net.connect(port, "127.0.0.1");
      await new Promise<void>((resolve, reject) => {
        clientSock!.once("connect", () => resolve());
        clientSock!.once("error", reject);
      });
      clientSock.write(
        `GET /api/events/stream HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: ${cookiePair}\r\nSec-Fetch-Site: same-origin\r\n\r\n`,
      );
      await new Promise<void>((resolve) => {
        clientSock!.once("data", () => {
          clientSock!.pause();
          resolve();
        });
      });

      const { session: padSession } = runtime.bus.registerSession({
        session: {
          id: "s_congest_pad",
          displayName: "Congest Pad",
          alias: "congest_pad",
          host: "codex",
          provider: "openai",
          harness: "codex",
          nativeIdentity: "native-congest-pad",
          workdir: home,
          adapterId: "inbox",
          communicationEnabled: true,
        },
      });
      const payloadPad = "X".repeat(65_536);
      for (let i = 0; i < 64; i++) {
        runtime.bus.updateSession({
          sessionId: padSession.id,
          displayName: `pad-${i}-${payloadPad}`,
        });
        if ((serverSocket?.writableLength ?? 0) > 2 * 1024 * 1024) break;
      }
      await new Promise((r) => setTimeout(r, 80));
      expect(serverSocket?.destroyed).toBe(false);
      expect(serverRes?.writableNeedDrain || (serverSocket?.writableLength ?? 0) > 0).toBe(true);

      // Revoke browser sessions while socket is actively congested -> MUST destroy both res and socket immediately!
      runtime.bindings.revokeBrowserSessions();
      expect(serverRes?.destroyed).toBe(true);
      expect(serverSocket?.destroyed).toBe(true);
    } finally {
      clientSock?.destroy();
      serverSocket?.destroy();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      runtime.store.close();
    }
  });

  it("W15-OBS-P3-02 & W15-OBS-P3-03: pendingDone is bounded under congestion and >24.85d expires clamps 32-bit setTimeout", async () => {
    const home = makeTempHome("keelbay-v18-sse-p3-");
    const runtime = createRuntime({ home });
    try {
      const { code } = runtime.bindings.issue();
      const cookiePair = runtime.bindings.connect(code, "http://127.0.0.1")!.split(";")[0]!;
      const chunks: string[] = [];
      let backpressure = true;

      const req = new EventEmitter() as unknown as http.IncomingMessage;
      req.method = "GET";
      req.headers = {
        cookie: cookiePair,
        "sec-fetch-site": "same-origin",
      };
      const res = new EventEmitter() as unknown as http.ServerResponse & {
        destroyed: boolean;
        writableEnded: boolean;
        writableLength: number;
      };
      res.destroyed = false;
      res.writableEnded = false;
      res.writableLength = 0;
      const bag = res as unknown as Record<string, unknown>;
      bag.setHeader = () => {};
      bag.writeHead = () => {};
      bag.flushHeaders = () => {};
      bag.write = (chunk: string) => {
        chunks.push(chunk);
        return !backpressure;
      };
      bag.end = () => { res.writableEnded = true; return res; };
      bag.destroy = () => { res.destroyed = true; return res; };

      // 1) W15-OBS-P3-03: expires > 0x7fffffff ms (~30 days ahead) MUST NOT overflow setTimeout to 1ms!
      const farFutureExpires = Date.now() + 0x7fffffff + 5 * 24 * 60 * 60 * 1000;
      streamEvents(req, res, runtime, 0, farFutureExpires, {
        congestionTimeoutMs: 60_000,
        lane2MaxPendingDone: 2,
        heartbeatIntervalMs: 60_000,
      });

      await new Promise((r) => setTimeout(r, 40));
      expect(res.destroyed).toBe(false);
      expect(res.writableEnded).toBe(false);

      // 2) W15-OBS-P3-02: While congested, emit 5 turn_progress_done events -> bounded to 2 + droppedFrames > 0!
      const { session: s } = runtime.bus.registerSession({
        session: {
          id: "s_done_cap",
          displayName: "Done Cap",
          alias: "done_cap",
          host: "codex",
          provider: "openai",
          harness: "codex",
          nativeIdentity: "native-done-cap",
          workdir: home,
          adapterId: "inbox",
          communicationEnabled: true,
        },
      });
      for (let i = 1; i <= 5; i++) {
        runtime.turnProgress.ingest(
          {
            sessionId: s.id,
            turnRunId: `run_cap_${i}`,
            attemptId: `att_${i}`,
            bindingEpoch: 1,
            deliveryConfirmed: true,
            at: Date.now(),
            delta: { kind: "text_delta", text: `hi-${i}` },
          },
          { seq: i },
        );
        runtime.turnProgress.finish(s.id, { turnRunId: `run_cap_${i}`, reason: "completed" });
      }

      // Release backpressure & emit drain -> only the 2 newest done frames + snapshot with droppedFrames >= 3!
      backpressure = false;
      res.emit("drain");
      const joined = chunks.join("");
      const doneMatches = [...joined.matchAll(/event: turn_progress_done\ndata: (.+)\n\n/g)].map((m) =>
        JSON.parse(m[1]!),
      );
      expect(doneMatches.length).toBeLessThanOrEqual(2);
      expect(doneMatches.map((d) => d.turnRunId)).toEqual(["run_cap_4", "run_cap_5"]);
      const snapMatches = [...joined.matchAll(/event: turn_progress_snapshot\ndata: (.+)\n\n/g)].map((m) =>
        JSON.parse(m[1]!),
      );
      expect(snapMatches.length).toBeGreaterThanOrEqual(1);
      expect(snapMatches.at(-1)!.droppedFrames).toBeGreaterThanOrEqual(3);

      req.emit("close");
    } finally {
      runtime.store.close();
    }
  });

  it("W15-OBS-P3-01 [P3]: scopedToolServer throws fail-closed on duplicate tool names", () => {
    expect(() =>
      scopedToolServer([
        { name: "dup_tool", description: "first", schema: z.strictObject({}), handler: () => ({ a: 1 }) },
        { name: "dup_tool", description: "second", schema: z.strictObject({}), handler: () => ({ a: 2 }) },
      ]),
    ).toThrow("duplicate_scoped_tool:dup_tool");

    expect(() =>
      scopedToolServer([
        { name: "tool_a", description: "a", schema: z.strictObject({}), handler: () => ({ a: 1 }) },
        { name: "tool_b", description: "b", schema: z.strictObject({}), handler: () => ({ b: 2 }) },
      ]),
    ).not.toThrow();
  });

  it("W15-OBS-P3-04 & W15-OBS-P3-05 [P3]: command() rejects Promise/thenable returns with rollback, and transportOnly requires non-empty Delivery* events", () => {
    const home = makeTempHome("keelbay-v18-sqlite-p3-");
    const dbPath = join(home, "keelbay.db");
    const store = new SqliteSnapshotStore(dbPath);
    const bus = new MemoryBus();
    try {
      store.save(bus);
      const { session } = store.command(bus, () =>
        bus.registerSession({
          session: {
            id: "s_snap_p3",
            displayName: "Initial Name",
            alias: "snap_p3",
            host: "codex",
            provider: "openai",
            harness: "codex",
            nativeIdentity: "native-snap-p3",
            workdir: home,
            adapterId: "inbox",
            communicationEnabled: true,
          },
        }),
      );

      // 1) W15-OBS-P3-04: Non-async function returning a Promise must throw async_transaction and roll back!
      expect(() =>
        store.command(bus, () => {
          bus.sessions.get(session.id)!.displayName = "Should Rollback Promise";
          return Promise.resolve("deferred");
        }),
      ).toThrow("async_transaction");

      // Custom thenable must also be rejected!
      expect(() =>
        store.command(bus, () => ({ then: () => {} })),
      ).toThrow("async_transaction");

      // 2) W15-OBS-P3-05: A "delivery"-scoped mutation with EMPTY dirty.events must NOT skip keyed sync!
      store.command(
        bus,
        () => {
          const cur = bus.sessions.get(session.id)!;
          bus.sessions.set(session.id, { ...cur, displayName: "Persisted Without Event" });
        },
        "delivery",
      );
    } finally {
      store.close();
    }

    // Reopen fresh store & verify "Persisted Without Event" survived restart!
    const reopened = new SqliteSnapshotStore(dbPath);
    try {
      const loaded = new MemoryBus();
      reopened.load(loaded);
      expect(loaded.sessions.get("s_snap_p3")?.displayName).toBe("Persisted Without Event");
    } finally {
      reopened.close();
    }
  });

  it("W15-OBS-P3-06 [P3]: read-only probe settlement preserves exact capture_disabled reason & rejection when parent live() fails with capture_disabled", async () => {
    const home = makeTempHome("keelbay-v18-bg-p3-");
    const runtime = createRuntime({ home });
    try {
      const learning = runtime.modules.service("learning") as { runtime: Background };
      const bg = learning.runtime as unknown as {
        executeReadOnlyProbe: (input: Record<string, unknown>) => Promise<unknown>;
        execute: (inv: {
          route: unknown;
          prompt: string;
          signal: AbortSignal;
          authorize?: (accountHash: string) => void;
        }) => Promise<unknown>;
        live: (task: unknown) => unknown;
        tasks: Map<string, Record<string, unknown>>;
        inFlights: Map<string, Record<string, unknown>>;
      };

      const bindings = defaultModelBindings({ codex: true, antigravity: false })!;
      runtime.modules.call("user", "keelbay_learning_configure", {
        expectedRevision: 0,
        enabled: ["individual"],
        dailySteps: 100,
        idleSeconds: 1,
        paused: false,
        autoCapture: true,
        captureDisabledScopes: [],
        models: { bindings, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
      });

      const parentJobId = "job_parent_w15_p3_06";
      const route = bindings.replay_execution!;
      const parentModel = {
        mode: "individual",
        role: "learning_study",
        key: "w15-p3-06-key",
        root: "w15-p3-06-root",
        refs: [],
        route,
        accountHash: "acct_hash_parent",
        authorization: "auth_parent",
        inputHash: "input_parent",
        charge: "reserved",
        lease: { id: "lease_1", day: "2026-12-30", until: Date.now() + 60_000 },
      };

      const parentJob = {
        id: parentJobId,
        mode: "individual",
        role: "learning_study",
        key: "w15-p3-06-key",
        state: "running",
        cursor: 0,
        model: parentModel,
      };
      bg.tasks.set(parentJobId, parentJob);
      bg.inFlights.set("individual", {
        id: parentJobId,
        control: new AbortController(),
        leaseUntil: Date.now() + 60_000,
        maxLeaseUntil: Date.now() + 120_000,
        childProbes: new Map<string, AbortController>(),
        probeChain: Promise.resolve(),
      });

      // Allow pre-flight & authorize live() checks, then simulate capture_disabled during probe settlement!
      let captureDisabledNow = false;
      bg.live = () => {
        if (captureDisabledNow) throw new Rejected(409, "capture_disabled");
        return {};
      };

      bg.execute = async (inv) => {
        inv.authorize?.("acct_hash_probe");
        captureDisabledNow = true;
        return {
          provider: route.provider,
          model: route.model,
          effort: route.effort,
          session: "s_probe_1",
          turn: "t_probe_1",
          accountHash: "acct_hash_probe",
          text: '{"ok":true}',
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      };

      await expect(
        bg.executeReadOnlyProbe({
          parentJobId,
          parentTask: parentModel,
          parentImmediate: true,
          route,
          probeRef: "probe/w15-p3-06",
          prompt: "test probe",
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow("probe_execution_failed");

      const probeJobs = [...bg.tasks.values()].filter((t) => t.id !== parentJobId);
      expect(probeJobs.length).toBe(1);
      expect(probeJobs[0]!.state).toBe("cancelled");
      expect(probeJobs[0]!.reason).toBe("capture_disabled");
      expect(probeJobs[0]!.rejection).toBe("capture_disabled");
    } finally {
      runtime.store.close();
    }
  });
});
