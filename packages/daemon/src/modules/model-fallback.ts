import { put, type MemoryBus } from "@keelbay/core";
import type { SqliteSnapshotStore } from "@keelbay/core/node";

export type FallbackRoute = {
  provider: string;
  model: string;
  effort?: string;
};

export type FallbackTrouble = "busy" | "unreachable" | "limit" | "uncertain" | "auth" | "other";

export type FallbackDoc = {
  key: string;
  primary?: FallbackRoute;
  to?: FallbackRoute;
  reason?: FallbackTrouble;
  failures: number;
  note?: string;
  switchedAt?: string;
  updatedAt: string;
};

export type FallbackDecision = {
  switched: boolean;
  autoReplayAllowed: boolean;
  activeRoute: FallbackRoute;
  failures: number;
  note?: string;
};

const DEFAULT_RETRYABLE_THRESHOLD = 3;

/**
 * Controlled persistent model fallback state machine (ported from RAQS `studio/src/models/fallback.ts`).
 *
 * Safety invariants:
 * - `uncertain` (unknown external side-effect) NEVER switches models and NEVER allows automatic replay.
 * - `busy` / `unreachable` switch only after `threshold` (default 3) consecutive failures.
 * - `limit` (rate/quota exhaustion) switches immediately on 1st failure when a fallback route exists.
 * - `switchBack()` restores the primary route on the next user turn so temporary fallbacks never stick silently.
 */
export class ModelFallbackStore {
  private readonly docs: Map<string, FallbackDoc>;

  constructor(
    private readonly store: SqliteSnapshotStore,
    private readonly bus: MemoryBus,
  ) {
    this.docs = store.records<FallbackDoc>("model.fallback");
  }

  get(key: string): FallbackDoc {
    return (
      this.docs.get(key) ?? {
        key,
        failures: 0,
        updatedAt: new Date(0).toISOString(),
      }
    );
  }

  /** Read-only snapshot of stored fallback health states (never mutates store). */
  list(): FallbackDoc[] {
    return [...this.docs.values()]
      .filter((doc) => Boolean(doc.to || doc.failures > 0 || doc.reason))
      .map((doc) => ({
        ...doc,
        ...(doc.primary ? { primary: { ...doc.primary } } : {}),
        ...(doc.to ? { to: { ...doc.to } } : {}),
      }))
      .sort((a, b) => a.key.localeCompare(b.key));
  }

  private save(doc: FallbackDoc): FallbackDoc {
    this.store.command(this.bus, (tx) => {
      this.store.putRecord(tx, "model.fallback", doc.key, doc);
      put(tx, this.docs, doc.key, doc);
    });
    return doc;
  }

  recordFailure(
    key: string,
    opts: {
      primary: FallbackRoute;
      fallback?: FallbackRoute;
      trouble: FallbackTrouble;
      threshold?: number;
    },
  ): FallbackDecision {
    const now = new Date().toISOString();
    const prev = this.get(key);
    const primary = { ...opts.primary };

    // Unknown external side-effect: strictly fail-closed, 0 auto-replay, 0 fallback switch.
    if (opts.trouble === "uncertain") {
      this.save({
        ...prev,
        key,
        primary,
        to: undefined,
        switchedAt: undefined,
        reason: "uncertain",
        failures: 0,
        note: "External execution state is uncertain; automatic fallback and replay are blocked.",
        updatedAt: now,
      });
      return {
        switched: false,
        autoReplayAllowed: false,
        activeRoute: primary,
        failures: 0,
        note: "External execution state is uncertain; automatic fallback and replay are blocked.",
      };
    }

    if (opts.trouble === "auth" || opts.trouble === "other" || !opts.fallback) {
      // release-check: When returning switched=false with activeRoute=primary, never leave stale `to` on disk.
      this.save({
        ...prev,
        key,
        primary,
        to: undefined,
        switchedAt: undefined,
        note: undefined,
        reason: opts.trouble,
        failures: prev.failures + 1,
        updatedAt: now,
      });
      return {
        switched: false,
        autoReplayAllowed: false,
        activeRoute: primary,
        failures: prev.failures + 1,
      };
    }

    const threshold = opts.trouble === "limit" ? 1 : Math.max(1, opts.threshold ?? DEFAULT_RETRYABLE_THRESHOLD);
    const failures = prev.failures + 1;
    if (failures >= threshold) {
      const fallback = { ...opts.fallback };
      const note = `Switched from ${primary.provider}/${primary.model} to fallback ${fallback.provider}/${fallback.model} after ${failures} ${opts.trouble} failure(s); will switch back on next user turn.`;
      this.save({
        key,
        primary,
        to: fallback,
        reason: opts.trouble,
        failures,
        note,
        switchedAt: now,
        updatedAt: now,
      });
      return {
        switched: true,
        autoReplayAllowed: true,
        activeRoute: fallback,
        failures,
        note,
      };
    }

    this.save({
      ...prev,
      key,
      primary,
      to: undefined,
      switchedAt: undefined,
      note: undefined,
      reason: opts.trouble,
      failures,
      updatedAt: now,
    });
    return {
      switched: false,
      autoReplayAllowed: true,
      activeRoute: primary,
      failures,
    };
  }

  /** Clear stale fallback/failure locks when the owner reconfigures or removes a primary binding (`release-check`). */
  reset(key: string, primary?: FallbackRoute): void {
    const prev = this.docs.get(key);
    if (!prev) return;
    this.save({
      key,
      ...(primary ? { primary: { ...primary } } : {}),
      to: undefined,
      reason: undefined,
      failures: 0,
      note: undefined,
      switchedAt: undefined,
      updatedAt: new Date().toISOString(),
    });
  }

  recordSuccess(key: string): void {
    const prev = this.docs.get(key);
    // release-check: Also clear lingering `reason` (e.g. single `uncertain` with `failures: 0`)
    // and `note` upon clean success while preserving `primary` & active fallback `to` until `switchBack`.
    if (!prev || (prev.failures === 0 && !prev.reason && !prev.note)) return;
    this.save({
      ...prev,
      failures: 0,
      reason: undefined,
      note: undefined,
      updatedAt: new Date().toISOString(),
    });
  }

  switchBack(key: string): FallbackRoute | undefined {
    const prev = this.docs.get(key);
    if (!prev?.primary) return undefined;
    const primary = { ...prev.primary };
    // release-check: Only reset when actively switched to a fallback route (`prev.to` set);
    // never wipe sub-threshold failure counters (1..2) or `reason: "uncertain"`!
    if (!prev.to) {
      return primary;
    }
    this.save({
      key,
      primary,
      to: undefined,
      reason: undefined,
      failures: 0,
      note: undefined,
      switchedAt: undefined,
      updatedAt: new Date().toISOString(),
    });
    return primary;
  }
}
