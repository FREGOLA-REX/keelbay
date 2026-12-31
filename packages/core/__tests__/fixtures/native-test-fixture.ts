import type { Readiness } from "../../src/adapter.js";
import type { Session } from "../../src/types.js";
import { MemoryBus, type InjectHook, type MemoryBusOptions } from "../../src/bus/memory-bus.js";

type Injected = { sessionId: string; nativeIdentity: string; query: string; epoch?: number };

export function setup(options: { writer?: MemoryBusOptions["writer"]; inject?: InjectHook; readiness?: (s: Session) => Readiness | Promise<Readiness> } = {}) {
  const injected: Injected[] = [];
  const hooks: MemoryBusOptions = {
    writer: options.writer,
    inject:
      options.inject ??
      (async ({ session, compiledQuery, delivery }) => {
        injected.push({ sessionId: session.id, nativeIdentity: session.nativeIdentity, query: compiledQuery, epoch: delivery.bindingEpoch });
        return { ok: true, adapterId: "codex-native", proof: "submitted" };
      }),
    readiness: options.readiness ? async (s) => options.readiness!(s) : undefined,
  };
  const bus = new MemoryBus(hooks);
  for (const [id, alias] of [["s_lead", "lead"], ["s_builder", "builder"]] as const) {
    bus.registerSession({
      session: {
        id,
        provider: "codex",
        harness: "cli",
        host: "headless",
        nativeIdentity: `thread-${alias}`,
        displayName: alias,
        alias,
        communicationEnabled: true,
        adapterId: "codex-native",
        workdir: "/tmp/w",
      },
      participantId: `p_${alias}`,
    });
  }
  const dm = (sessionId: string, text: string, key: string) =>
    bus.send({
      conversationId: bus.ensureDirectConversation(sessionId).id,
      senderId: "user",
      target: { kind: "participant", id: `p_${sessionId.slice(2)}` },
      text,
      idempotencyKey: key,
      source: "user",
    });
  const state = (id: string) => bus.getDelivery(id)!;
  return { bus, injected, dm, state };
}
