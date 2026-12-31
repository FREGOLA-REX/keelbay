import { barrier } from "./test-barrier.js";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { NativeTurnAdapter, codexCli, codexDialect } from "@keelbay/adapters";
import { reserveWorkdir } from "../../adapters/src/native/workdir-lease.js";
import { createRuntime, seedDemoRoom, snapshotForUi, type DaemonRuntime } from "./runtime.js";

const fake = fileURLToPath(new URL("../../adapters/src/native/fixtures/fake-codex.mjs", import.meta.url));
let rt: DaemonRuntime, dir: string, cwd: string, path: string, queue: string;
function open() {
  rt = createRuntime({
    hydrate: true,
    native: (onTurnEnd) => [
      new NativeTurnAdapter({
        id: "codex-native",
        cli: { ...codexCli, binary: async () => fake },
        dialect: codexDialect(join(dir, "sessions")),
        mcp: { command: process.execPath, args: [] },
        onTurnEnd,
      }),
    ],
  });
}
function close() {
  rt.modules.close();
  rt.store.close();
}
function send(key: string, recipient = "b") {
  return rt.bus
    .send({
      conversationId: "dm_" + recipient,
      senderId: "user",
      target: { kind: "participant", id: "p" + recipient },
      text: recipient === "b" ? "Review the two rounding examples" : key,
      idempotencyKey: key,
    })
    .then((x) => x.deliveries[0]!);
}
function peer(id: string, directory: string) {
  const file = join(dir, "sessions", "2026", "12", "13", "rollout-123-" + id + ".jsonl");
  writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { id, cwd: directory } }) + "\n");
  utimesSync(file, 1, 1);
  rt.bus.registerSession({
    session: { ...rt.bus.sessions.get("b")!, id, alias: id, nativeIdentity: id, workdir: directory },
    participantId: "p" + id,
  });
  rt.bus.ensureDirectConversation(id);
  return file;
}
function rows() {
  return JSON.parse(readFileSync(queue, "utf8"));
}
function seed(id = "thread") {
  writeFileSync(path, JSON.stringify({ type: "session_meta", payload: { id, cwd } }) + "\n");
  const old = new Date(Date.now() - 300_000);
  utimesSync(path, old, old);
}

// Do not poll for recovery or mark either session ready. On a timeout
// retain enough evidence to distinguish waiting for the kernel, host
// preflight, submission and observing the end of the first turn.
async function checkReleaseOrder() {
  const adapter = rt.native[0]!;
  const check = adapter.readiness.bind(adapter);
  const started = performance.now();
  const trace: unknown[] = [];
  const stamp = (stage: string, id: string) => trace.push([Math.round(performance.now() - started), stage, id]);
  const off = rt.bus.onEvent(e => {
    if (e.eventType.startsWith("Delivery") || e.eventType === "SessionExecutionChanged") stamp(e.eventType, e.entityId);
  });
  const readiness = vi.spyOn(adapter, "readiness").mockImplementation(async (session, channel) => {
    stamp("preflight", session.id);
    const result = await check(session, channel);
    stamp(result.ready ? "ready" : result.reason, session.id);
    return result;
  });
  try {
    await send("after", "late");
    stamp("returned", "late");
    await vi.waitFor(() => {
      expect(rt.bus.deliveries.map(d => d.state)).toEqual(["submitted", "submitted"]);
      expect([...rt.bus.runtime.values()].every(r => r.execution === "idle")).toBe(true);
    }, { timeout: 2500 });
    expect(readiness.mock.calls.map(([s]) => s.id)).toEqual(["b", "late"]);
    expect(rt.bus.events.filter(e => e.eventType === "DeliveryDispatching").map(e => e.entityId))
      .toEqual(rt.bus.deliveries.map(d => d.id));
    for (const d of rt.bus.deliveries) {
      expect(rt.store.submissions.history(d.id)).toHaveLength(1);
      expect(rt.bus.receiptsForDelivery(d.id).filter(r => r.proofLevel === "native_confirmed")).toHaveLength(1);
    }
  } catch (error) {
    console.error(JSON.stringify({ trace, states: rt.bus.deliveries.map(d =>
      [d.state, d.reason, d.attemptCount, adapter.isRunning(d.recipientSessionId)]) }));
    throw error;
  } finally {
    off();
    readiness.mockRestore();
  }
}

describe.skipIf(process.platform === "win32")("native submission channels", () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "keelbay-queue-"));
    cwd = join(dir, "work");
    mkdirSync(cwd);
    vi.stubEnv("KEELBAY_HOME", join(dir, "daemon"));
    vi.stubEnv("CODEX_HOME", dir);
    vi.stubEnv("FAKE_CODEX_MODE", "writer");
    const day = join(dir, "sessions", "2026", "12", "13");
    mkdirSync(day, { recursive: true });
    path = join(day, "rollout-123-thread.jsonl");
    queue = join(dir, "queue-thread");
    seed();
    open();
    rt.bus.registerSession({
      session: {
        id: "b",
        alias: "b",
        displayName: "B",
        nativeIdentity: "thread",
        workdir: cwd,
        provider: "codex",
        host: "terminal",
        harness: "cli",
        communicationEnabled: true,
        adapterId: "codex-native",
      },
      participantId: "pb",
    });
    rt.bus.ensureDirectConversation("b");
  });
  afterEach(() => {
    close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(dir, { force: true, recursive: true });
  });

  it("orders one directory across aliases and sessions without polling every waiter, even on concurrent ticks", async () => {
    const alias = join(dir, "alias"), other = join(dir, "independent");
    symlinkSync(cwd, alias, "dir");
    mkdirSync(other);
    const original = peer("first", alias);
    peer("last", cwd);
    peer("parallel", other);
    vi.stubEnv("FAKE_CODEX_MODE", "ok");
    const adapter = rt.native[0]!;
    const check = adapter.readiness.bind(adapter);
    const seen: string[] = [];
    const { promise: wait, resolve: release } = barrier();
    vi.spyOn(adapter, "readiness").mockImplementation(async (session, channel) => {
      seen.push(session.id);
      if (session.id === "b") await wait;
      return check(session, channel);
    });
    const start = send("lead");
    try {
      const [first, skipped, last, parallel] = await Promise.all([
        send("draft", "first"), send("discard", "last"), send("last", "last"), send("parallel", "parallel"),
      ]);
      expect(parallel.state).toBe("submitted");
      expect(first).toMatchObject({ state: "held", reason: "workdir_busy", attemptCount: 0 });
      expect(last).toMatchObject({ state: "held", reason: "workdir_busy", attemptCount: 0 });
      rt.bus.cancelDelivery({ deliveryId: skipped.id, actorId: "user" });
      await rt.bus.reviseMessage({ messageId: first.messageId, actorId: "user", text: "revised in line" });
      await Promise.all([rt.bus.tick(), rt.bus.tick()]);
      expect(seen).toEqual(["b", "parallel"]);
    } finally {
      release();
      await start;
    }
    const follow = await send("follow");
    await vi.waitFor(() => {
      expect(rt.bus.getDelivery(follow.id)?.state).toBe("submitted");
      expect([...rt.bus.runtime.values()].every(r => r.execution === "idle")).toBe(true);
    }, { timeout: 5000 });
    expect(seen).toEqual(["b", "parallel", "first", "last", "b"]);
    expect(readFileSync(original, "utf8")).toContain("revised in line");
    for (const d of rt.bus.deliveries) {
      const count = d.state === "cancelled" ? 0 : 1;
      expect(rt.store.submissions.history(d.id)).toHaveLength(count);
      expect(rt.bus.receiptsForDelivery(d.id).filter(r => r.proofLevel === "native_confirmed")).toHaveLength(count);
    }
  }, 10000);

  function holdNativeStart() {
    const entered = barrier(), release = barrier();
    const adapter = rt.native[0]!;
    const check = adapter.readiness.bind(adapter);
    const inject = vi.spyOn(adapter, "inject");
    vi.spyOn(adapter, "readiness").mockImplementationOnce(async (...args) => {
      const ready = await check(...args);
      entered.resolve();
      await release.promise;
      return ready;
    });
    return { entered, release, inject };
  }

  it.each(["wait", "return", "restart", "pause"] as const)(
    "separates a human dispatch receipt from the native launch without changing the decision (%s)",
    async mode => {
      vi.stubEnv("FAKE_CODEX_MODE", "ok");
      const roomId = "room_dev";
      await seedDemoRoom(rt);
      await rt.bus.joinRoom({ conversationId: roomId, participantId: "pb" });
      const { workId } = await rt.modules.call("user", "keelbay_plan_set", {
        roomId, objective: "Review", autoDispatch: false, idempotencyKey: "plan",
        steps: [{ id: "check", effect: "local", title: "Audit", assignee: "b", produces: ["review"] }],
      }) as { workId: string };
      const dispatch = (wait: boolean) => rt.modules.call("user", "keelbay_work_dispatch", {
        workId, stepId: "check", expectedRevision: 1, idempotencyKey: "same",
        ...(wait ? {} : { waitForNativeStart: false }),
      });
      const { entered, release, inject } = holdNativeStart();
      let settled = false;
      const pending = Promise.resolve(dispatch(mode === "wait")).finally(() => { settled = true; });
      try {
        await entered.promise;
        if (mode === "wait") expect(settled).toBe(false);
        else expect(await pending).toMatchObject({ replayed: false, dispatchPending: true, delivery: { state: "queued" } });
        expect(inject).not.toHaveBeenCalled();
        expect(await dispatch(mode !== "wait")).toMatchObject({ replayed: true, delivery: { state: "queued" } });
        expect(rt.bus.deliveries).toHaveLength(1);
        if (mode === "restart") { close(); open(); }
        if (mode === "pause") await rt.bus.setRoomPaused(roomId, true);
      } finally {
        release.resolve();
      }
      if (mode === "wait") expect(await pending).toMatchObject({ replayed: false, delivery: { state: "submitted" } });
      if (mode === "restart") await rt.tick();
      if (mode === "pause") {
        await vi.waitFor(() => expect(rt.bus.deliveries[0]?.state).toBe("held"));
        expect(inject).not.toHaveBeenCalled();
        await rt.bus.setRoomPaused(roomId, false);
        await rt.tick();
      }
      await vi.waitFor(() => {
        expect(rt.bus.deliveries.map(d => d.state)).toEqual(["submitted"]);
        expect(rt.native[0]!.isRunning("b")).toBe(false);
      });
      expect(inject).toHaveBeenCalledTimes(mode === "restart" ? 0 : 1);
      expect(rt.store.submissions.history(rt.bus.deliveries[0]!.id)).toHaveLength(1);
      expect(await dispatch(true)).toMatchObject({ replayed: true, delivery: { state: "submitted" } });
    },
  );

  it.each(["finish", "restart", "pause"] as const)(
    "records the result before a native successor starts, without bypassing its admission (%s)",
    async phase => {
      vi.stubEnv("FAKE_CODEX_MODE", "ok");
      const roomId = "room_dev";
      await seedDemoRoom(rt);
      await rt.bus.joinRoom({ conversationId: roomId, participantId: "pb" });
      const { workId } = await rt.modules.call("user", "keelbay_plan_set", {
        roomId, objective: "Reconcile invoice", autoDispatch: true, idempotencyKey: "plan",
        steps: [
          { id: "author", effect: "local", title: "Draft", assignee: "s_builder", produces: ["amount"] },
          { id: "check", effect: "local", title: "Audit", assignee: "b", produces: ["review"],
            inputs: [{ stepId: "author", item: "amount" }] },
        ],
      }) as { workId: string };
      const [first] = rt.bus.deliveries;
      const attemptId = rt.bus.getMessage(first!.messageId)!.dispatch!.ref;
      const submit = () => rt.modules.call("s_builder", "keelbay_work_submit", {
        workId, attemptId, items: [{ name: "amount", text: "1450 cents" }], idempotencyKey: "send",
      });
      const { entered, release, inject } = holdNativeStart();
      const submitting = submit();
      try {
        await entered.promise;
        expect(await submitting).toMatchObject({
          replayed: false, result: { state: "recorded" }, dispatchPending: true,
          delivery: { submissionId: first!.submissionId, state: "submitted" },
        });
        expect(await submit()).toMatchObject({ replayed: true, result: { state: "recorded" } });
        expect(rt.bus.deliveries.map(d => d.state)).toEqual(["submitted", "queued"]);
        expect(inject).not.toHaveBeenCalled();
        if (phase === "restart") { close(); open(); }
        if (phase === "pause") await rt.bus.setRoomPaused(roomId, true);
      } finally {
        release.resolve();
      }
      if (phase === "restart") await rt.tick();
      if (phase === "pause") {
        await vi.waitFor(() => expect(rt.bus.deliveries[1]?.state).toBe("held"));
        expect(inject).not.toHaveBeenCalled();
        await rt.bus.setRoomPaused(roomId, false);
        await rt.tick();
      }
      await vi.waitFor(() => {
        expect(rt.bus.deliveries.map(d => d.state)).toEqual(["submitted", "submitted"]);
        expect(rt.native[0]!.isRunning("b")).toBe(false);
      });
      expect(inject).toHaveBeenCalledTimes(phase === "restart" ? 0 : 1);
      expect(rt.store.submissions.history(rt.bus.deliveries[1]!.id)).toHaveLength(1);
      const view = await rt.modules.call("user", "keelbay_work_get", { workId });
      expect(view).toMatchObject({ steps: [
        { status: "delivered" }, { status: "awaiting_submission", attempt: { inputs: [{ text: "1450 cents" }] } },
      ] });
    },
  );

  it.each(["send", "release", "tick"] as const)(
    "leaves an unfinished %s preflight to the next writer without consulting the closed archive",
    async phase => {
      vi.stubEnv("FAKE_CODEX_MODE", "ok");
      const old = rt;
      const adapter = old.native[0]!;
      const started = barrier(), ready = barrier();
      const inject = vi.spyOn(adapter, "inject");
      if (phase === "release") {
        old.bus.setSessionExecution("b", "running");
        await send("deferred");
      }
      if (phase === "tick") {
        vi.spyOn(adapter, "readiness").mockResolvedValueOnce({ ready: false, reason: "offline" });
        expect(await send("deferred")).toMatchObject({ state: "held", reason: "offline" });
      }
      const seen = vi.spyOn(adapter, "readiness").mockClear().mockImplementation(async () => {
        started.resolve();
        await ready.promise;
        return { ready: true } as const;
      });
      const pending = phase === "send" ? send("deferred")
        : phase === "release" ? old.bus.reportExecution("b", "idle") : old.tick();
      await started.promise;
      const [delivery] = old.bus.deliveries;
      expect(delivery?.attemptCount).toBe(0);
      expect(old.store.submissions.history(delivery!.id)).toEqual([]);
      close();
      open();
      const read = vi.spyOn(old.bus, "getMessage");
      const write = vi.spyOn(old.store, "command");
      ready.resolve();
      await pending;
      expect(read).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(inject).not.toHaveBeenCalled();
      expect(seen).toHaveBeenCalledTimes(1);
      expect(rt.bus.deliveries).toMatchObject([{ attemptCount: 0 }]);
      await rt.tick();
      await vi.waitFor(() => {
        expect(rt.bus.getDelivery(delivery!.id)).toMatchObject({ state: "submitted", attemptCount: 1 });
        expect(rt.bus.runtime.get("b")!.execution).toBe("idle");
      });
      expect(rt.store.submissions.history(delivery!.id)).toHaveLength(1);
      expect(rt.bus.receiptsForDelivery(delivery!.id).filter(r => r.proofLevel === "native_confirmed")).toHaveLength(1);
      expect(readFileSync(path, "utf8").split("Review the two rounding examples")).toHaveLength(2);
    },
  );

  it("keeps an external lease quiet after restart and checks current permission at release", async () => {
    vi.stubEnv("FAKE_CODEX_MODE", "ok");
    const target = peer("next", cwd);
    const external = reserveWorkdir(cwd)!;
    try {
      await send("revoke");
      await send("second", "next");
      rt.persist();
      close();
      open();
      const seen = vi.spyOn(rt.native[0]!, "readiness");
      const events = rt.bus.events.length;
      await Promise.all([rt.bus.tick(), rt.bus.tick()]);
      expect(rt.bus.deliveries.map(d => [d.reason, d.attemptCount])).toEqual([
        ["workdir_busy", 0], ["workdir_busy", 0],
      ]);
      expect(rt.bus.events).toHaveLength(events);
      expect(seen).not.toHaveBeenCalled();
      await rt.bus.setCommunicationEnabled("b", false);
    } finally {
      external.close();
    }
    await Promise.all([rt.bus.tick(), rt.bus.tick()]);
    await vi.waitFor(() => expect(rt.bus.runtime.get("next")!.execution).toBe("idle"));
    expect(rt.bus.deliveries).toMatchObject([
      { state: "held", reason: "disabled", attemptCount: 0 },
      { state: "submitted", attemptCount: 1 },
    ]);
    expect(readFileSync(path, "utf8")).not.toContain("Review the two");
    expect(readFileSync(target, "utf8")).toContain("second");
  });

  it("passes the slot on after a pre-start writer refusal without waiting for a tick or switching channels", async () => {
    peer("next", cwd);
    const adapter = rt.native[0]!;
    const check = adapter.readiness.bind(adapter);
    vi.spyOn(adapter, "readiness").mockImplementation((session, channel) => {
      if (session.id === "next") vi.stubEnv("FAKE_CODEX_MODE", "ok");
      return check(session, channel);
    });
    const [refused, pending] = await Promise.all([send("refused"), send("continue", "next")]);
    expect(refused).toMatchObject({ state: "held", reason: "attached", attemptCount: 1 });
    await vi.waitFor(() => {
      expect(rt.bus.getDelivery(pending.id)).toMatchObject({ state: "submitted", attemptCount: 1 });
      expect(rt.bus.runtime.get("next")!.execution).toBe("idle");
    });
    expect(rt.store.submissions.history(refused.id)).toHaveLength(1);
    expect(existsSync(queue)).toBe(false);
  });

  it("commits the folder wait before publishing it and keeps priority on an immediate restart", async () => {
    vi.stubEnv("FAKE_CODEX_MODE", "ok");
    peer("late", cwd);
    rt.persist();
    const db = new DatabaseSync(rt.paths.db, { readOnly: true });
    const durable = () => JSON.parse(String(db.prepare("SELECT json FROM deliveries").get()?.json));
    const seen: unknown[] = [];
    const off = rt.bus.onEvent(e => { if (e.eventType === "DeliveryHeld") seen.push(durable()); });
    const external = reserveWorkdir(cwd)!;
    try {
      const first = await send("locked");
      expect(first).toMatchObject({ state: "held", reason: "workdir_busy", attemptCount: 0 });
      expect(durable()).toEqual(JSON.parse(JSON.stringify(first)));
      expect(seen).toEqual([durable()]);
      expect(rt.bus.contextSnapshots.size).toBe(0);
      expect(rt.store.submissions.history(first.id)).toEqual([]);
    } finally {
      off();
      db.close();
      external.close();
    }
    close();
    open();
    expect(rt.bus.deliveries[0]).toMatchObject({ state: "held", reason: "workdir_busy" });
    await checkReleaseOrder();
  });

  it("respects acceptance order across a cold T1 without a saved wait reason", async () => {
    vi.stubEnv("FAKE_CODEX_MODE", "ok");
    peer("late", cwd);
    // Abort a preflight hold after intake. Recovery has only the T1 record.
    const pause = vi.spyOn(rt.native[0]!, "readiness").mockRejectedValueOnce(Error("hold"));
    const db = new DatabaseSync(rt.paths.db);
    try {
      db.exec(`CREATE TRIGGER deny_hold BEFORE INSERT ON events
        WHEN json_extract(NEW.json,'$.eventType')='DeliveryHeld'
        BEGIN SELECT RAISE(ABORT,'cannot hold'); END`);
      await expect(send("early")).rejects.toThrow("cannot hold");
      expect(rt.bus.deliveries[0]).toMatchObject({ state: "queued", attemptCount: 0 });
      expect(rt.bus.deliveries[0]!.reason).toBeUndefined();
      db.exec("DROP TRIGGER deny_hold");
    } finally {
      pause.mockRestore();
      db.close();
    }
    close();
    open();
    await checkReleaseOrder();
  });

  it.each([false, true])("merges a room seat release with earlier folder waits (host busy: %s)", async busy => {
    vi.stubEnv("FAKE_CODEX_MODE", "ok");
    const other = join(dir, "other");
    mkdirSync(other);
    peer("lead", other);
    const conversationId = rt.bus.createRoom({ id: "room_shared", title: "Shared", createdBy: "user", wakeMode: "swarm" }).id;
    for (const participantId of ["plead", "pb"]) await rt.bus.joinRoom({ conversationId, participantId });
    await rt.bus.updateRoomPolicy({ conversationId, maxConcurrent: 1 });

    const adapter = rt.native[0]!;
    const check = adapter.readiness.bind(adapter);
    const seen: string[] = [];
    const { promise: wait, resolve: release } = barrier();
    vi.spyOn(adapter, "readiness").mockImplementation(async (session, channel) => {
      seen.push(session.id);
      if (session.id === "lead") {
        await wait;
        return { ready: false, reason: "attached" };
      }
      if (busy && seen.length === 2) return { ready: false, reason: "busy" };
      return check(session, channel);
    });

    const external = reserveWorkdir(cwd)!;
    const occupying = send("occupy", "lead");
    try {
      expect((await send("prior")).reason).toBe("workdir_busy");
      const later = await rt.bus.send({
        conversationId, source: "agent", senderId: "plead", target: { kind: "participant", id: "pb" },
        text: "Check the totals", idempotencyKey: "late",
      });
      expect(later.deliveries[0]).toMatchObject({ state: "queued", reason: "seats" });
    } finally {
      external.close();
      release();
      await occupying;
    }
    const inputs = rt.bus.deliveries.filter(d => d.recipientSessionId === "b");
    const order = () => rt.bus.events.filter(e => e.eventType === "DeliveryDispatching").map(e => e.entityId);
    if (busy) {
      expect(seen).toEqual(["lead", "b"]);
      expect(order()).toEqual([]);
      expect(inputs.map(d => [d.state, d.reason])).toEqual([["queued", "busy"], ["queued", "busy"]]);
      await rt.bus.markSessionReady("b");
    }
    await vi.waitFor(() => {
      expect(inputs.map(d => d.state)).toEqual(["submitted", "submitted"]);
      expect(rt.bus.runtime.get("b")!.execution).toBe("idle");
    }, { timeout: 2500 });
    expect(order()).toEqual(inputs.map(d => d.id));
    expect(inputs.map(d => rt.store.submissions.history(d.id).length)).toEqual([1, 1]);
    expect(readFileSync(path, "utf8")).toMatch(/Review the two[\s\S]*Check the totals/);
  });

  it("does not let fresh input jump the line between a lock release and the next tick", async () => {
    vi.stubEnv("FAKE_CODEX_MODE", "ok");
    peer("late", cwd);
    const external = reserveWorkdir(cwd)!;
    try {
      expect((await send("before")).reason).toBe("workdir_busy");
    } finally {
      external.close();
    }
    await checkReleaseOrder();
  });

  it.each([false, true])(
    "only the owner may opt into result submission for a particular Codex step (%s)",
    async (approve) => {
      const argv = join(dir, "argv.log");
      vi.stubEnv("FAKE_CODEX_ARGS_LOG", argv);
      vi.stubEnv("FAKE_CODEX_MODE", "ok");
      const roomId = "r";
      rt.bus.createRoom({ id: roomId, title: "Review", createdBy: "user" });
      await rt.bus.joinRoom({ conversationId: roomId, participantId: "pb" });
      const input = {
        roomId,
        assignee: "b",
        objective: "Review",
        requiredItems: ["report"],
        effect: "local",
        idempotencyKey: "send",
        approveResult: approve || undefined,
      };
      const w = (await rt.modules.call("user", "keelbay_work_start", input)) as any;
      await vi.waitFor(() => expect(rt.native[0]!.isRunning("b")).toBe(false));
      const args = JSON.parse(readFileSync(argv, "utf8").trim()).argv;
      expect(args.filter((v: string) => v.includes("approval_mode"))).toEqual(
        approve ? ['mcp_servers.keelbay.tools.keelbay_work_submit.approval_mode="approve"'] : [],
      );
      const view = (await rt.modules.call("user", "keelbay_work_get", { workId: w.workId })) as any;
      expect(view.steps[0]).toMatchObject({
        status: "awaiting_submission",
        attempt: { turnEnded: { outcome: "no_result" } },
      });
      expect(view.steps[0].attempt.items).toBeUndefined();
      await rt.modules.tick();
      expect(rt.bus.deliveries).toHaveLength(1);
    },
  );
  it.each([true, false])("requires fresh, separate result approvals after reassignment (renew %s)", async renew => {
    const argv = join(dir, "approve.log");
    vi.stubEnv("FAKE_CODEX_ARGS_LOG", argv);
    vi.stubEnv("FAKE_CODEX_MODE", "ok");
    const roomId = "r";
    rt.bus.createRoom({ id: roomId, title: "Review", createdBy: "user" });
    peer("reader", cwd);
    peer("author", cwd);
    for (const id of ["b", "reader", "author"])
      await rt.bus.joinRoom({ conversationId: roomId, participantId: "p" + id });
    const user = async (name: string, args: object) => rt.modules.call("user", "keelbay_" + name, args);
    const { workId } = await user("plan_set", {
      roomId, objective: "Review", idempotencyKey: "start", autoDispatch: true,
      steps: [
        { id: "one", title: "Draft", effect: "local", assignee: "b", produces: ["answer"], approveResult: true },
        { id: "two", title: "Check", effect: "local", assignee: "reader", produces: ["review"], approveResult: true,
          inputs: [{ stepId: "one", item: "answer" }] },
      ],
    }) as { workId: string };
    const read = async () => (await user("work_get", { workId }) as {
      steps: { current: string; approveResult?: boolean; recovery: { choices: { preview: string }[]; renew: string[] } }[];
    }).steps;
    await vi.waitFor(() => expect(rt.native[0]!.isRunning("b")).toBe(false));
    const request = async () => {
      const [s] = await read();
      expect(s!.recovery.renew).toEqual(["two"]);
      return {
        workId, expectedRevision: 1, stepId: "one", retryOf: s!.current, idempotencyKey: "reassign", reason: "Recount",
        replacement: { sessionId: "author", preview: s!.recovery.choices[0]!.preview, approveResults: renew ? ["one", "two"] : [] },
      };
    };
    for (const sessionId of ["reader", "author"]) {
      const old = await request();
      rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId, delegate: true, auto: false, accept: false });
      await expect(user("work_dispatch", old)).rejects.toThrow("reassignment_changed");
    }
    expect(rt.bus.deliveries).toHaveLength(1);
    await user("work_dispatch", await request());
    await vi.waitFor(() => expect(rt.native[0]!.isRunning("author")).toBe(false));
    expect((await read())[1]!.approveResult).toBe(renew ? true : undefined);
    const approvals = readFileSync(argv, "utf8").trim().split("\n").map(line =>
      JSON.parse(line).argv.filter((s: string) => s.includes("approval_mode")));
    const once = ['mcp_servers.keelbay.tools.keelbay_work_submit.approval_mode="approve"'];
    expect(approvals).toEqual([once, renew ? once : []]);
  });

  it.each(["approval-text", "approval-event"])("distinguishes the Codex approval signal from error text (%s)", async mode => {
    vi.stubEnv("FAKE_CODEX_MODE", mode);
    const roomId = "r";
    rt.bus.createRoom({ id: roomId, title: "Receipts", createdBy: "user" });
    await rt.bus.joinRoom({ conversationId: roomId, participantId: "pb" });
    const { workId } = await rt.modules.call("user", "keelbay_work_start", {
      roomId, assignee: "b", objective: "Review", effect: "local", requiredItems: ["report"], idempotencyKey: "work",
    }) as { workId: string };
    await vi.waitFor(() => expect(rt.native[0]!.isRunning("b")).toBe(false));
    const approval = mode === "approval-event";
    expect(await rt.modules.call("user", "keelbay_work_get", { workId })).toMatchObject({
      userDecision: approval ? "submission" : "missing",
      steps: [{ status: "awaiting_submission", attempt: { turnEnded: { outcome: approval ? "approval_required" : "failed" } } }],
    });
    expect(rt.bus.deliveries).toHaveLength(1);
  });

  it("does not repeat a one-time result approval on retry after restart", async () => {
    const argv = join(dir, "argv.log");
    vi.stubEnv("FAKE_CODEX_ARGS_LOG", argv);
    vi.stubEnv("FAKE_CODEX_MODE", "ok");
    const roomId = "r";
    rt.bus.createRoom({ id: roomId, title: "Review", createdBy: "user" });
    await rt.bus.joinRoom({ conversationId: roomId, participantId: "pb" });
    const initial = (await rt.modules.call("user", "keelbay_work_start", {
      roomId,
      assignee: "b",
      objective: "Review",
      requiredItems: ["report"],
      effect: "local",
      approveResult: true,
      idempotencyKey: "once",
    })) as any;
    await vi.waitFor(() => expect(rt.native[0]!.isRunning("b")).toBe(false));
    close();
    open();
    seed();
    const next = (await rt.modules.call("user", "keelbay_work_dispatch", {
      workId: initial.workId,
      stepId: "s1",
      expectedRevision: 1,
      retryOf: initial.attemptId,
      reason: "Second opinion",
      idempotencyKey: "again",
    })) as any;
    await vi.waitFor(() => expect(rt.native[0]!.isRunning("b")).toBe(false));
    expect(next.attemptId).not.toBe(initial.attemptId);
    const logs = readFileSync(argv, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).argv);
    expect(logs.map((args) => args.filter((v: string) => v.includes("approval_mode")))).toEqual([
      ['mcp_servers.keelbay.tools.keelbay_work_submit.approval_mode="approve"'],
      [],
    ]);
  });
  it("backs off only after an actual writer refusal, persists the deadline and still permits explicit queueing", async () => {
    const held = await send("held");
    expect(held.reason).toBe("attached");
    close();
    open();
    await rt.tick();
    await rt.tick();
    const current = rt.bus.getDelivery(held.id)!;
    expect(rt.store.submissions.history(held.id)).toHaveLength(1);
    expect(Date.parse(current.nextAttemptAt!)).toBeGreaterThan(Date.now());
    expect(rt.bus.canQueueInIde(current)).toBe(true);
    const queued = await rt.bus.submitToIde(held.id, 1, held.submissionId!);
    expect(queued.nextAttemptAt).toBeUndefined();
    expect(queued.state).toBe("submitted");
    expect(rows()).toHaveLength(1);
  });

  it("tries the frozen direct submission again when its delay expires and rechecks authorization", async () => {
    const d = await send("wait");
    const advance = (to: number) => vi.setSystemTime(to);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const first = Date.parse(d.nextAttemptAt!);
      expect(Number.isFinite(first)).toBe(true);
      advance(first - 1);
      await rt.tick();
      expect(rt.store.submissions.history(d.id)).toHaveLength(1);
      advance(first);
      await rt.tick();
      expect(rt.store.submissions.history(d.id)).toHaveLength(2);
      const later = Date.parse(rt.bus.getDelivery(d.id)!.nextAttemptAt!);
      expect(later - first).toBe(30000);
      let next = later;
      for (const count of [3, 4]) {
        advance(next);
        await rt.tick();
        expect(rt.store.submissions.history(d.id)).toHaveLength(count);
        const scheduled = Date.parse(rt.bus.getDelivery(d.id)!.nextAttemptAt!);
        expect(scheduled - next).toBe(60000);
        next = scheduled;
      }
      await rt.bus.setCommunicationEnabled("b", false);
      expect(snapshotForUi(rt.bus).deliveries[0]).not.toHaveProperty("canQueueInIde");
      advance(next);
      await rt.tick();
      expect(rt.bus.getDelivery(d.id)).toMatchObject({ state: "held", reason: "disabled" });
      expect(rt.store.submissions.history(d.id)).toHaveLength(4);
      expect(existsSync(queue)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preflight waits do not freeze a draft or authorize stale queue actions", async () => {
    utimesSync(path, new Date(), new Date());
    const d = await send("preflight");
    await rt.tick();
    expect(d).toMatchObject({ state: "held", reason: "attached", attemptCount: 0 });
    expect(d.nextAttemptAt).toBeUndefined();
    expect(rt.bus.contextSnapshots.get(d.id)).toBeUndefined();
    await rt.bus.reviseMessage({ messageId: d.messageId, actorId: "user", text: "Review only the first example" });
    await expect(rt.bus.submitToIde(d.id, 1, null)).rejects.toThrow();
    expect(rt.store.submissions.history(d.id)).toHaveLength(0);
    await rt.bus.submitToIde(d.id, 2, null);
    const frozen = rt.bus.contextSnapshots.get(d.id)!.query;
    expect(frozen).toContain("Review only the first example");
    expect(frozen).not.toContain("Review the two rounding examples");
    expect(rows()).toHaveLength(1);
    expect(rows()[0].input[0].text).toBe(frozen);
  });

  it("A19: only an exact refusal and a fresh owner action can switch channels, retaining the original payload", async () => {
    const d = await send("a");
    expect(d).toMatchObject({ state: "held", reason: "attached", channel: "headless_resume" });
    expect(existsSync(queue)).toBe(false);
    expect(snapshotForUi(rt.bus).deliveries[0]).toMatchObject({ canQueueInIde: true });
    await expect(rt.bus.submitToIde(d.id, 1, null)).rejects.toThrow();
    const invoke = () => rt.bus.submitToIde(d.id, 1, d.submissionId!);
    const results = await Promise.allSettled([invoke(), invoke()]);
    expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const [s1, s2] = rt.store.submissions.history(d.id);
    expect(s1).toMatchObject({ state: "absent", channel: "headless_resume", ordinal: 1 });
    expect(s2).toMatchObject({ state: "confirmed", channel: "ide_queue", ordinal: 2, payload_hash: s1.payload_hash });
    const text = rt.bus.contextSnapshots.get(d.id)!.query;
    expect(rows()).toEqual([{ id: "q0", clientUserMessageId: s2.id, input: [{ type: "text", text }] }]);
    expect(rt.bus.unreadDeliveries("b")).toHaveLength(0);
    expect(rt.bus.receiptsForDelivery(d.id).map((r) => r.proofLevel)).toEqual(["enqueued"]);
    const input = { kind: "input" as const, text, nativeEventId: "i1", nativeTime: "now" };
    rt.bus.recordNativeRead("b", "codex-native", { source: path, observations: [input], cursor: 100 });
    expect(rt.bus.receiptsForDelivery(d.id).map((r) => r.proofLevel)).toEqual(["enqueued", "native_confirmed"]);
    await expect(invoke()).rejects.toThrow();
    expect(rows()).toHaveLength(1);
  });

  it("3/10: a lost response, delayed queue visibility and a restart restore the exact receipt once", async () => {
    utimesSync(path, new Date(), new Date());
    const d = await send("b");
    expect(d.submissionId).toBeUndefined();
    vi.stubEnv("FAKE_QUEUE_DROP", "1");
    const result = await rt.bus.submitToIde(d.id, 1, null);
    expect(result.state).toBe("uncertain");
    expect(rows()).toHaveLength(1);
    vi.stubEnv("FAKE_QUEUE_HIDE", "1");
    close();
    open();
    for (let i = 0; i < 3; i++) await rt.tick();
    expect(rt.bus.getDelivery(d.id)?.state).toBe("uncertain");
    await expect(rt.bus.submitToIde(d.id, 1, result.submissionId!)).rejects.toThrow();
    vi.stubEnv("FAKE_QUEUE_HIDE", "");
    const [row] = rows();
    writeFileSync(queue, JSON.stringify([{ ...row, input: [{ type: "text", text: "different" }] }]));
    expect(await rt.bus.reconcileUncertain()).toBe(false);
    writeFileSync(queue, JSON.stringify([row]));
    await Promise.all([rt.bus.reconcileUncertain(), rt.bus.reconcileUncertain()]);
    expect(rt.bus.getDelivery(d.id)?.state).toBe("submitted");
    expect(rt.bus.receiptsForDelivery(d.id)).toMatchObject([{ proofLevel: "enqueued", nativeMessageId: "q0" }]);
    expect(rt.store.submissions.history(d.id)).toHaveLength(1);
    expect(rows()).toHaveLength(1);
    expect(rt.bus.runtime.get("b")?.execution).toBe("idle");
  });

  it("never applies another thread's refusal to this one, even with identical writer text", async () => {
    vi.stubEnv("FAKE_CODEX_MODE", "foreign-writer");
    const d = await send("foreign");
    expect(d.state).toBe("uncertain");
    await expect(rt.bus.submitToIde(d.id, 1, d.submissionId!)).rejects.toThrow();
    expect(existsSync(queue)).toBe(false);
  });

  it("rejects a mismatched session, changed message, revoked permission and room instructions", async () => {
    seed("unrelated");
    expect((await send("wrong")).reason).toBe("identity_changed");
    seed();
    const d = await send("edit");
    await rt.bus.reviseMessage({ messageId: d.messageId, actorId: "user", text: "changed" });
    await expect(rt.bus.submitToIde(d.id, 1, d.submissionId!)).rejects.toThrow();
    rt.bus.createRoom({ id: "room", title: "Room", createdBy: "user" });
    await rt.bus.joinRoom({ conversationId: "room", participantId: "pb" });
    const task = await rt.bus.send({
      conversationId: "room",
      text: "call a tool",
      senderId: "user",
      idempotencyKey: "room",
      target: { kind: "participant", id: "pb" },
    });
    expect(task.deliveries[0].reason).toBe("attached");
    await expect(rt.bus.submitToIde(task.deliveries[0].id, 1, task.deliveries[0].submissionId!)).rejects.toThrow();
    const revoke = await send("revoke");
    const pending = rt.bus.submitToIde(revoke.id, 1, revoke.submissionId!);
    await rt.bus.setCommunicationEnabled("b", false);
    await expect(pending).rejects.toThrow();
    expect(existsSync(queue)).toBe(false);
  });
});
