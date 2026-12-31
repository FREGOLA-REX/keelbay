import type { MemoryBus, NativeSyncCheckpoint, Session, SessionAdapter } from "@keelbay/core";

// The in-flight input reference is private to the writer. Readers and
// adapters continue to receive the existing synchronization fields.
export function syncView({ pendingInputId: _input, ...view }: NativeSyncCheckpoint) {
  return view;
}

// Bound the read rate even when a host flushes a token at a time. The first
// hint starts the clock, so a continuous stream cannot starve the reader.
const REFRESH_MS = 60;
type Reader = {
  epoch: number;
  pending?: NodeJS.Timeout;
  active?: Promise<void>;
  next?: Promise<void>;
  watch?: { source: string; version?: string; stop: () => void };
};

/** One reader per binding. Registration, turn-end, periodic reconciliation
 * and optional host hints all enter here. Hints carry no content or authority. */
export class NativeSync {
  private readers = new Map<string, Reader>();
  private off?: () => void;
  private closed = false;

  constructor(
    private readonly bus: MemoryBus,
    private readonly adapterFor: (session: Session) => SessionAdapter,
  ) {}

  start() {
    if (this.closed || this.off) return;
    this.off = this.bus.onEvent(({ eventType, entityId }) => {
      if (eventType === "SessionBindingChanged" || eventType === "SessionRegistered") this.drop(entityId);
      else if (eventType !== "SessionUpdated") return;
      const session = this.bus.sessions.get(entityId);
      if (session?.archivedAt) this.drop(entityId);
      else if (session && !this.readers.has(entityId)) this.schedule(session);
    });
    for (const session of this.bus.sessions.values()) if (!session.archivedAt) this.schedule(session);
  }

  private reader(session: Session) {
    const epoch = session.bindingEpoch ?? 1;
    const prior = this.readers.get(session.id);
    if (prior?.epoch === epoch) return prior;
    if (prior) this.drop(session.id);
    const reader: Reader = { epoch };
    this.readers.set(session.id, reader);
    return reader;
  }

  private drop(id: string) {
    const reader = this.readers.get(id);
    if (!reader) return;
    this.readers.delete(id);
    clearTimeout(reader.pending);
    reader.watch?.stop();
  }

  close() {
    this.closed = true;
    this.off?.();
    this.off = undefined;
    for (const id of this.readers.keys()) this.drop(id);
  }

  private schedule(session: Session) {
    if (!this.off || session.archivedAt || !this.adapterFor(session).readNative) return;
    const reader = this.reader(session);
    if (reader.pending || reader.next) return;
    reader.pending = setTimeout(() => {
      reader.pending = undefined;
      this.sync(session.id).catch((error) => console.error("[keelbay] native sync failed:", error));
    }, REFRESH_MS).unref();
  }

  sync(id: string): Promise<void> {
    const session = this.bus.sessions.get(id);
    if (this.closed || !session || session.archivedAt) return Promise.resolve();
    const adapter = this.adapterFor(session);
    if (!adapter.readNative) return Promise.resolve();
    const reader = this.reader(session);
    clearTimeout(reader.pending);
    reader.pending = undefined;
    // A caller arriving during a read may already know about later bytes.
    // Wait for one more read from the committed cursor, not the old promise.
    if (reader.active) {
      const resume = () => {
        reader.next = undefined;
        if (this.readers.get(id) === reader) return this.sync(id);
      };
      reader.next ??= reader.active.then(resume, resume);
      return reader.next;
    }
    reader.active = this.read(session, adapter, reader).finally(() => { reader.active = undefined; });
    return reader.active;
  }

  private async read(session: Session, adapter: SessionAdapter, reader: Reader) {
    const id = session.id;
    const previous = this.bus.nativeCheckpoints.get(id);
    const current = () => !this.closed && !session.archivedAt && this.bus.sessions.get(id) === session &&
      this.readers.get(id) === reader && (session.bindingEpoch ?? 1) === reader.epoch &&
      previous === this.bus.nativeCheckpoints.get(id);
    let result;
    try {
      result = await adapter.readNative!(session, previous?.cursor ?? 0, previous && syncView(previous));
      if (previous?.lastSuccessAt && result.source !== previous.source && current())
        result = await adapter.readNative!(session, 0);
    } catch (error) {
      if (current()) this.bus.recordNativeReadError(id, session.nativeIdentity, error instanceof Error ? error.message : String(error));
      return;
    }
    if (!current()) return;
    // Storage errors propagate. Only a verified, committed source may be
    // watched. A failed subscription never changes coverage or delivery.
    this.bus.recordNativeRead(id, adapter.id, result);
    if (!this.off || this.readers.get(id) !== reader) return;
    const { source, version, progress } = result;
    if (progress === "more" && (result.cursor !== previous?.cursor || result.reset)) this.schedule(session);
    if (!adapter.watchNative || (reader.watch?.source === source && reader.watch.version === version)) return;
    reader.watch?.stop();
    reader.watch = undefined;
    try {
      const stop = adapter.watchNative(source, (hint) => {
        if (this.readers.get(id) !== reader || reader.watch?.stop !== stop) return;
        if (hint !== "changed") {
          reader.watch = undefined;
          stop();
        }
        if (hint !== "unavailable") this.schedule(session);
      });
      reader.watch = { source, version, stop };
      this.schedule(session); // close the gap between the read and subscription
    } catch {
      // Missing path, watcher limit, or unsupported volume. The regular
      // reconciliation will re-locate the source and try again.
    }
  }
}
