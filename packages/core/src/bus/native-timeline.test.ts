import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import type { NativeObservation } from "../adapter.js";
import { SqliteSnapshotStore } from "../store/sqlite-snapshot.js";
import { MemoryBus } from "./memory-bus.js";
import { setup } from "../../__tests__/fixtures/native-test-fixture.js";
import { NATIVE_WINDOW } from "./native-timeline.js";

const lead = "s_lead";
const source = "lead.jsonl";
const page = { source, version: "v1" };
const event = (kind: NativeObservation["kind"], id: string, text = ""): NativeObservation =>
  ({ nativeEventId: id, nativeTime: "2026-12-01T00:00:00Z", kind, text });

it("retains an exact input across other sessions, eviction, restarts and a failed native commit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keelbay-native-"));
  const file = join(dir, "bus.db");
  let writer = new SqliteSnapshotStore(file);
  const probe = new DatabaseSync(file);
  try {
    const fixture = setup({ writer });
    let bus = fixture.bus;
    const ask = await fixture.dm(lead, "核对账单", "r1");
    const delivery = ask.deliveries[0]!;
    const input = event("input", "first", fixture.injected[0]!.query);
    const read = (cursor: number, ...observations: NativeObservation[]) =>
      bus.recordNativeRead(lead, "codex-native", { ...page, observations, cursor });
    const [confirmed] = read(10, input);
    const reopen = (legacy = false) => {
      writer.close();
      if (legacy) probe.prepare("UPDATE native_checkpoints SET json=json_remove(json,'$.pendingInputId') WHERE id=?").run(lead);
      writer = new SqliteSnapshotStore(file);
      bus = writer.load(new MemoryBus({ writer }));
    };
    // An active session may displace every event of another session.
    for (let n = 0; n < NATIVE_WINDOW * 1.3; n += 1000)
      bus.recordNativeRead("s_builder", "codex-native", {
        source: "builder.jsonl", cursor: n + 1000,
        observations: Array.from({ length: 1000 }, (_, i) => event("output", String(n + i), "progress")),
      });
    expect(bus.listNativeEvents(lead)).toEqual([]);
    expect(read(10, input)).toEqual([]);
    expect(bus.listNativeEvents(lead)).toEqual([]);
    expect(read(11, { ...event("output", "progress", "稍等"), phase: "commentary" })[0])
      .toMatchObject({ correlation: "inferred", correlatedMessageId: ask.message.id });
    expect(bus.messages).toHaveLength(1);
    reopen(true);
    bus.recordNativeReadError(lead, source, "temporary");
    expect(read(12, { ...event("output", "progress2", "核对中"), phase: "commentary" })[0]?.turnRunId)
      .toEqual(confirmed!.turnRunId);
    expect(bus.nativeCheckpoints.get(lead)?.pendingInputId).toBe(confirmed!.id);
    reopen();
    const notices: string[] = [];
    bus.onEvent(e => notices.push(e.eventType));
    probe.exec(`CREATE TRIGGER fail_native BEFORE INSERT ON native_events
      BEGIN SELECT RAISE(ABORT,'disk_failure'); END`);
    const result = event("output", "report", "19.31 CNY");
    const end = event("turn_completed", "end");
    expect(() => read(14, result, end)).toThrow("disk_failure");
    expect(bus.nativeCheckpoints.get(lead)).toMatchObject({ cursor: 12, pendingInputId: confirmed!.id });
    expect(notices).toEqual([]);
    expect(bus.messages).toHaveLength(1);
    expect(bus.listNativeEvents(lead).map(e => e.nativeEventId)).toEqual(["progress", "progress2"]);
    expect(writer.nativeArchive.turn(bus, delivery.id)?.events.map(e => e.nativeEventId)).toEqual(["progress", "progress2"]);
    probe.exec("DROP TRIGGER fail_native");
    reopen();
    const [reply] = read(14, result, end);
    expect(reply).toMatchObject({
      correlatedMessageId: ask.message.id, correlatedDeliveryId: delivery.id,
      correlation: "inferred", turnRunId: confirmed!.turnRunId,
    });
    expect(bus.messages[1]).toMatchObject({ nativeReplyId: reply!.id, causalParentIds: [ask.message.id] });
    expect(bus.nativeCheckpoints.get(lead)?.pendingInputId).toBeNull();
    reopen(true);
    expect(read(14, input, result, end)).toEqual([]);
    expect(read(15, event("output", "foreign", "其他回合"))[0]?.correlation).toBe("unknown");
    const turn = writer.nativeArchive.turn(bus, delivery.id);
    expect(turn?.input.id).toBe(confirmed!.id);
    expect(turn?.events.map(e => e.nativeEventId)).toEqual(["progress", "progress2", "report", "end"]);
    expect(turn?.more).toBe(false);
    expect(bus.messages).toHaveLength(2);
    expect(bus.deliveries).toHaveLength(1);
    expect(bus.receipts.filter(r => r.proofLevel === "native_confirmed")).toHaveLength(1);
  } finally {
    probe.close();
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

it.each(["input", "turn_started", "turn_failed", "reset", "version", "rebind"] as const)(
  "never carries the previous exact input beyond %s", async (boundary) => {
    const { bus, dm, injected } = setup();
    await dm(lead, "one task", "first");
    const read = (cursor: number, observations: NativeObservation[], reset = false) =>
      bus.recordNativeRead(lead, "codex-native", {
        ...page, cursor, observations, reset,
        version: cursor > 1 && boundary === "version" ? "v2" : "v1",
      });
    expect(read(1, [event("input", "one", injected[0]!.query)])[0]?.correlation).toBe("exact");
    if (boundary === "rebind") bus.rebindSession({ sessionId: lead, nativeIdentity: "other" });
    else if (boundary === "reset" || boundary === "version") read(2, [], boundary === "reset");
    else read(2, [event(boundary, "two", "unrelated")]);
    expect(read(3, [event("output", "three", "another answer")])[0]?.correlation).toBe("unknown");
    expect(bus.messages).toHaveLength(1);
    expect(bus.deliveries).toHaveLength(1);
  },
);

it("pages only the first confirmed input across replay, source changes and binding replacement", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keelbay-record-"));
  const file = join(dir, "bus.db");
  let writer = new SqliteSnapshotStore(file);
  try {
    const fixture = setup({ writer });
    let bus = fixture.bus;
    const ask = await fixture.dm(lead, "only this delivery", "first");
    const id = ask.deliveries[0]!.id;
    const input = event("input", "origin", fixture.injected[0]!.query);
    const open = (after?: string) => writer.nativeArchive.turn(bus, id, after);
    expect(open()).toBeUndefined();
    const recorded = bus.recordNativeRead(lead, "codex-native", {
      ...page, cursor: 1, observations: [event("output", "previous", "private"), input,
        ...Array.from({ length: 38 }, (_, i) => event("output", "p" + i, "text" + i)),
        event("output", "long", "甲".repeat(8002)), event("turn_failed", "failed", "host stopped"),
        event("input", "copy", input.text), event("output", "duplicate", "wrong answer"),
        event("output", "extra", "another copy")],
    });
    const first = open()!;
    expect(first.input.id).toBe(recorded[1]!.id);
    expect(first.events).toHaveLength(16);
    expect(first.more).toBe(true);
    expect(open(recorded[0]!.id)).toBeUndefined();
    expect(open(recorded.at(-2)!.id)).toBeUndefined();
    expect(open("missing")).toBeUndefined();
    // Reopen a pre-index database. The page cursor identifies an event, not a row number.
    writer.close();
    const probe = new DatabaseSync(file);
    probe.exec("DROP INDEX native_inputs_by_delivery");
    probe.close();
    writer = new SqliteSnapshotStore(file);
    bus = writer.load(new MemoryBus({ writer }));
    const next = open(first.events.at(-1)!.id)!;
    const last = open(next.events.at(-1)!.id)!;
    expect(last.more).toBe(false);
    expect(last.events.at(-1)?.kind).toBe("turn_failed");
    expect(last.events.at(-2)).toMatchObject({ clipped: true });
    expect([...first.events, ...next.events, ...last.events]).toEqual(recorded.slice(2, -3));
    bus.recordNativeReadError(lead, source, "offline");
    expect(open()).toEqual(first);
    bus.recordNativeRead(lead, "codex-native", {
      source, cursor: 2, version: "v2", observations: [input, event("output", "new", "wrong version")],
    });
    expect(open()).toEqual({ ...first, previousSource: true });
    expect(open(first.events.at(-1)!.id)).toEqual({ ...next, previousSource: true });
    expect(open(recorded.at(-2)!.id)).toBeUndefined();
    bus.rebindSession({ sessionId: lead, nativeIdentity: "elsewhere" });
    expect(open()).toBeUndefined();
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(["missing positions", "inconsistent positions", "legacy checkpoint", "legacy input pointer"])(
  "does not assume continuity across unlocated damage (%s)", async variant => {
    const { bus, dm, injected } = setup();
    await dm(lead, "first", "first");
    const input = event("input", "sent", injected[0]!.query);
    const answer = event("output", "after", "unrelated answer");
    const read = (cursor: number, observations: NativeObservation[], gaps = 0) =>
      bus.recordNativeRead(lead, "codex-native", { ...page, cursor, observations, gaps });
    if (variant.startsWith("legacy")) {
      read(1, [input]);
      const previous = bus.nativeCheckpoints.get(lead)!;
      previous.gaps = 1;
      if (variant === "legacy checkpoint") delete previous.pendingInputId;
    } else if (variant === "missing positions") read(1, [input], 1);
    else read(1, [{ ...input, pageGapsBefore: 1 }, { ...answer, pageGapsBefore: 0 }], 1);
    expect(read(2, [event("output", "next", "second unrelated answer")])[0]?.correlation).toBe("unknown");
    expect(bus.messages).toHaveLength(1);
    expect(bus.nativeCheckpoints.get(lead)?.pendingInputId).toBeNull();
  },
);
