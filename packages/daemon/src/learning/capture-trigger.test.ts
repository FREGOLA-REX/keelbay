import { expect, it, vi } from "vitest";
import { builder, configure, def, roomId, rt } from "../../__tests__/fixtures/learning.js";
import type { CaptureWatermark } from "../modules/learning/memory-capture.js";
import { messageKey } from "../modules/history-contract.js";
import { defaultModelBindings } from "../modules/learning/model-roles.js";
import type { MemoryMaintainer } from "../modules/learning/memory-maintainer.js";

for (const origin of ["room", "native"] as const) {
  it(`only a capture-eligible ${origin} input may request an immediate memory flush`, async () => {
    const scope = origin === "room" ? "room:" + roomId : "session:" + builder;
    const capture = rt.modules.service<MemoryMaintainer>("memory")!.autoCapture;
    const flush = vi.spyOn(capture, "flush");
    const send = async (i: number) => {
      const text = "/remember use UTC for settlement batch " + i;
      if (origin === "room") await def(text);
      else rt.bus.recordNativeRead(builder, "memory-input", {
        source: builder, version: "v1", cursor: i, length: i, progress: "complete", gaps: 0,
        observations: [{ nativeEventId: "input-" + i, kind: "input", text, nativeTime: new Date().toISOString() }],
      });
      await new Promise<void>(resolve => queueMicrotask(resolve));
    };
    await configure({ autoCapture: true, captureDisabledScopes: [scope] });
    await send(1);
    expect.soft(flush).not.toHaveBeenCalledWith(true);
    flush.mockClear();
    await configure({ autoCapture: true, captureDisabledScopes: [] });
    await send(2);
    expect(flush).toHaveBeenCalledWith(true);
    flush.mockClear();
    await configure({ autoCapture: false });
    await send(3);
    expect(flush).not.toHaveBeenCalledWith(true);
  });
}

it("leaves another room's persisted batch pending until an authorized trigger", async () => {
  const other = rt.bus.createRoom({ id: "room_settlement", title: "Settlement", createdBy: "user" });
  rt.bus.joinRoom({ conversationId: other.id, participantId: "p_builder" });
  await configure({
    autoCapture: true, backfill: "on", idleSeconds: 90, captureDisabledScopes: ["room:" + roomId],
    models: { bindings: defaultModelBindings({ codex: false, antigravity: true })!,
      dailyCalls: 10, perRoot: 5, timeoutSeconds: 60 },
  });
  const send = async (text: string, idempotencyKey: string) => (await rt.bus.send({
    conversationId: other.id, target: { kind: "room", id: other.id },
    senderId: "user", text, idempotencyKey,
  })).message;
  const entry = messageKey(await send("Always settle in the currency of the original invoice.", "settlement-policy"));
  const capture = rt.modules.service<MemoryMaintainer>("memory")!.autoCapture;
  capture.flush(false);
  const batches = () => [...rt.store.records<CaptureWatermark>("memory.watermarks").values()];
  const pending = () => batches().flatMap(row => row.pendingKeys);
  expect(pending()).toContain(entry);
  await def("/remember use whole units in daily reports");
  expect(pending()).toContain(entry);
  await send("/remember use decimal amounts in final statements", "settlement-trigger");
  expect(pending()).not.toContain(entry);
  const dispatched = batches().flatMap(row => Object.values(row.dispatchedKeys ?? {}).flat());
  expect(dispatched).toContain(entry);
});
