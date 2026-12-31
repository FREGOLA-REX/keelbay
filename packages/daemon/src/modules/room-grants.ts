import { buildGrant, rollbackSeats, withReceipt } from "./room-grant-state.js";
import { put, type Membership, type RoomAutoCandidate, type RoomAutoImpact, type RoomAutoView, type UnitOfWork } from "@keelbay/core";
import { createHash, randomUUID } from "node:crypto";
import type { MemoryBus, SqliteSnapshotStore } from "@keelbay/core/node";
import { z } from "zod";
import {
  autoPresetSchema,
  grantEpochs,
  grantSchema,
  Rejected,
  requireThat,
  type Actor,
  type Binding,
  type Grant,
  type GrantProvenance,
  type RoomAccessState,
} from "./host-contract.js";

export function readableSeat(m: Membership) {
  return !m.leftAt && m.permissions.includes("read");
}

const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Room delegation, identity epochs and one-shot native preferences all
 * depend on the same current member. No delivery state is owned here. */
export class RoomGrants {
  private readonly grants: Map<string, Grant>;
  private readonly roomAccess: Map<string, RoomAccessState>;
  constructor(
    private readonly bus: MemoryBus,
    private readonly store: SqliteSnapshotStore,
    private readonly has: (name: string) => boolean,
  ) {
    this.grants = store.records("grants");
    this.roomAccess = store.records("room_access");
  }
  member(roomId: string, sessionId: string) {
    const session = this.bus.sessions.get(sessionId);
    if (!session || session.archivedAt || this.bus.conversations.get(roomId)?.kind !== "room") return;
    return this.bus.memberships.find(
      (m) =>
        m.conversationId === roomId &&
        readableSeat(m) &&
        this.bus.participants.get(m.participantId)?.sessionId === sessionId,
    );
  }

  bind(roomId: string, aliasOrId: string): Binding {
    const session = aliasOrId.startsWith("@")
      ? [...this.bus.sessions.values()].find((s) => s.alias === aliasOrId.slice(1) && !s.archivedAt)
      : this.bus.sessions.get(aliasOrId);
    const member = session && this.member(roomId, session.id);
    requireThat(session && member && member.permissions.includes("write"), "not_active_member", 403);
    return { sessionId: session.id, epoch: session.bindingEpoch ?? 1, membershipEpoch: member.membershipEpoch ?? 1 };
  }

  current(roomId: string, b: Binding) {
    const m = this.member(roomId, b.sessionId);
    return (
      !!m &&
      (m.membershipEpoch ?? 1) === b.membershipEpoch &&
      m.permissions.includes("write") &&
      (this.bus.sessions.get(b.sessionId)?.bindingEpoch ?? 1) === b.epoch
    );
  }

  grant(roomId: string, actor: Actor) {
    const grant = this.grants.get(JSON.stringify([roomId, actor]));
    return grant && this.current(roomId, grant) ? grant : undefined;
  }

  canDelegate(actor: Actor) {
    return (
      actor === "user" ||
      [...this.grants.values()].some((g) => g.delegate && g.sessionId === actor && this.current(g.roomId, g))
    );
  }

  canAccept(actor: Actor) {
    return (
      actor === "user" ||
      [...this.grants.values()].some((g) => g.accept && g.delegate && g.sessionId === actor && this.current(g.roomId, g))
    );
  }

  roomRevision(roomId: string): string {
    const access = this.roomAccess.get(roomId);
    const activeGrants = [...this.grants.values()]
      .filter((g) => g.roomId === roomId && this.current(roomId, g))
      .sort((a, b) => a.sessionId.localeCompare(b.sessionId))
      .map((g) => [
        g.sessionId,
        g.epoch,
        g.membershipEpoch,
        g.delegate,
        g.auto,
        g.accept,
        g.generation,
        g.roleRevision ?? null,
        grantEpochs(g),
        g.provenance ?? null,
        g.codex ?? null,
      ]);
    const activeMembers = this.bus.memberships
      .filter((m) => m.conversationId === roomId && !m.leftAt)
      .flatMap((m) => {
        const sid = this.bus.participants.get(m.participantId)?.sessionId;
        const session = sid ? this.bus.sessions.get(sid) : undefined;
        if (!session || session.archivedAt) return [];
        return [
          [
            session.id,
            session.bindingEpoch ?? 1,
            m.membershipEpoch ?? 1,
            m.permissions,
            session.communicationEnabled,
            !!this.bus.runtime.get(session.id)?.writable,
            session.provider === "reader",
          ] as const,
        ];
      })
      .sort((a, b) => a[0].localeCompare(b[0]));
    return sha256([access?.revision ?? "initial", activeGrants, activeMembers]);
  }

  /** A Codex prompt preference is tied to an exact seat. No previous grant implies no consent. */
  codexAccess(roomId: string, sessionId: string) {
    const session = this.bus.sessions.get(sessionId);
    const m = this.member(roomId, sessionId);
    if (!this.has("work") || session?.adapterId !== "codex-native" || !m?.permissions.includes("write")) return;
    const grant = this.grant(roomId, sessionId);
    const revision = sha256([
      roomId,
      sessionId,
      session.bindingEpoch ?? 1,
      m.membershipEpoch ?? 1,
      grant?.roleRevision ?? grant?.generation,
      grant?.codex?.revision,
    ]);
    return { sessionId, enabled: grant?.codex?.enabled === true, revision };
  }

  private saveAccess(tx: UnitOfWork, state: RoomAccessState) {
    this.store.putRecord(tx, "room_access", state.roomId, state);
    put(tx, this.roomAccess, state.roomId, state);
  }

  /** Record a room trust topology change inside `room_access` within the caller's transaction so SQLite triggers
   * atomically advance `provenance.epoch` (`policy_epoch`) with zero edits to `provenance.ts`. */
  recordTrustTopology(
    tx: UnitOfWork,
    roomId: string,
    trustTopology: "shared_boundary" | "personal_team",
    downgradeReason?: string,
  ) {
    const existing = this.roomAccess.get(roomId) ?? { roomId, revision: "initial", requests: [] };
    const next: RoomAccessState = {
      ...existing,
      revision: sha256([existing.revision, trustTopology, downgradeReason ?? "", Date.now()]),
      trustTopology,
      trustUpdatedAt: new Date().toISOString(),
      ...(downgradeReason ? { trustDowngradeReason: downgradeReason } : { trustDowngradeReason: undefined }),
    };
    this.saveAccess(tx, next);
  }

  authorize(input: z.output<typeof grantSchema>) {
    const { roomId, sessionId } = input;
    const reqKey = input.idempotencyKey ? "member:" + input.idempotencyKey : undefined;
    const { idempotencyKey: _idem, mode: _mode, ...digestPayload } = input;
    const reqDigest = reqKey ? sha256(["member", digestPayload]) : undefined;
    if (reqKey) {
      const existing = this.roomAccess.get(roomId)?.requests.find((r) => r.key === reqKey);
      if (existing) {
        requireThat(existing.digest === reqDigest, "idempotency_conflict", 409);
        return { ...(existing.result as Grant), replayed: true };
      }
    }
    requireThat(input.expectedRevision === this.roomRevision(roomId), "refresh_room_access", 409);
    requireThat(!(input.auto || input.accept) || input.delegate, "enable_delegation_first", 422);
    requireThat(!input.revokeHistorical || !input.delegate, "disable_delegation_first", 422);
    const same = this.grant(roomId, sessionId);
    const sameRoles = Boolean(
      same && same.auto === input.auto && same.delegate === input.delegate && same.accept === input.accept,
    );
    if (input.codex) {
      const seat = this.codexAccess(roomId, sessionId);
      requireThat(seat && seat.revision === input.codex.revision, "refresh_room_access");
    }
    const explicitRevokeHistorical = input.revokeHistorical === true;
    if (same && sameRoles && !explicitRevokeHistorical && (!input.codex || !!same.codex?.enabled === input.codex.enabled)) {
      if (reqKey && reqDigest) {
        const state = this.roomAccess.get(roomId) ?? { roomId, revision: "initial", requests: [] };
        this.store.command(this.bus, (tx) => this.saveAccess(tx, withReceipt(state, reqKey, reqDigest, same)));
      }
      return same;
    }
    // Preserve existing Codex preference when updating roles without a `codex` field.
    const nextCodex: Grant["codex"] | undefined = input.codex
      ? !same?.codex || same.codex.enabled !== input.codex.enabled
        ? { enabled: input.codex.enabled, revision: randomUUID() }
        : same.codex
      : same?.codex;

    const prevState = this.roomAccess.get(roomId);
    const breaksPreset = Boolean(
      prevState?.preset?.enabled &&
        prevState.preset.delegate?.sessionId === sessionId &&
        (!input.delegate || !input.auto),
    );
    let nextProvenance: GrantProvenance | undefined;
    if (sameRoles) {
      nextProvenance = same?.provenance;
    } else if (same?.provenance) {
      const prevAdded = same.provenance.presetAdded ?? {};
      const nextAdded = {
        delegate: same.delegate === input.delegate ? Boolean(prevAdded.delegate) : false,
        auto: same.auto === input.auto ? Boolean(prevAdded.auto) : false,
      };
      const stillMatchesPreset = Boolean(
        !breaksPreset &&
          prevState?.preset?.enabled &&
          prevState.preset.delegate?.sessionId === sessionId &&
          input.delegate &&
          input.auto &&
          same.provenance.presetId === prevState.preset.presetId,
      );
      nextProvenance =
        nextAdded.delegate || nextAdded.auto || stillMatchesPreset
          ? { presetAdded: nextAdded, ...(stillMatchesPreset ? { presetId: same.provenance.presetId } : {}) }
          : undefined;
    }

    const roles = { delegate: input.delegate, auto: input.auto, accept: input.accept };
    const binding = this.bind(roomId, sessionId);
    const rotateSupport = Boolean(!input.delegate && (same?.delegate || explicitRevokeHistorical));
    const grant = buildGrant(roomId, binding, same, roles, nextCodex, nextProvenance, rotateSupport);
    const index = JSON.stringify([roomId, sessionId]);
    const nextState: RoomAccessState = {
      // W10-DEFECT-03: Preserve persisted `trustTopology`, `trustUpdatedAt`, and `trustDowngradeReason` across grant updates.
      ...(prevState ?? {}),
      roomId,
      revision: randomUUID(),
      ...(prevState?.preset
        ? { preset: breaksPreset ? { ...prevState.preset, enabled: false } : prevState.preset }
        : {}),
      requests: prevState?.requests ?? [],
    };
    this.store.command(this.bus, (tx) => {
      // Only an explicit revocation rotates support and invalidates signed facts.
      if (rotateSupport && same) {
        const prior = grantEpochs(same);
        const reason = prior.delegate ?? prior.support ?? same.generation;
        this.store.acceptances.bindingChanged(tx, sessionId, "grant:" + reason, roomId, true);
      }
      this.store.putRecord(tx, "grants", index, grant);
      put(tx, this.grants, index, grant);
      this.saveAccess(tx, reqKey && reqDigest ? withReceipt(nextState, reqKey, reqDigest, grant) : nextState);
      this.bus.moduleChanged("grants", sessionId, roomId);
    });
    return grant;
  }

  roomAccessView(
    roomId: string,
    measure?: (roomId: string, sessionIds: readonly string[]) => RoomAutoImpact,
  ): { revision: string; auto: RoomAutoView } {
    const policy = this.bus.policies.get(roomId);
    const suggestedSessionId = policy?.coordinatorParticipantId
      ? this.bus.participants.get(policy.coordinatorParticipantId)?.sessionId
      : undefined;
    const candidates: RoomAutoCandidate[] = [];
    for (const m of this.bus.memberships) {
      if (m.conversationId !== roomId || m.leftAt) continue;
      const sid = this.bus.participants.get(m.participantId)?.sessionId;
      const session = sid ? this.bus.sessions.get(sid) : undefined;
      if (!session || session.archivedAt) continue;
      const ineligibleReasons: string[] = [];
      if (session.provider === "reader") ineligibleReasons.push("reader_session");
      if (!m.permissions.includes("write")) ineligibleReasons.push("read_only_member");
      if (!this.bus.runtime.get(session.id)?.writable) ineligibleReasons.push("not_writable");
      if (!session.communicationEnabled) ineligibleReasons.push("communication_disabled");
      candidates.push({
        sessionId: session.id,
        alias: session.alias,
        displayName: session.displayName,
        epoch: session.bindingEpoch ?? 1,
        membershipEpoch: m.membershipEpoch ?? 1,
        eligible: ineligibleReasons.length === 0,
        ineligibleReasons,
        ...(session.id === suggestedSessionId ? { isSuggested: true } : {}),
      });
    }
    candidates.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    const suggestedDelegate = suggestedSessionId
      ? candidates.find((c) => c.sessionId === suggestedSessionId)
      : undefined;

    const state = this.roomAccess.get(roomId);
    const activeDelegates = [...this.grants.values()]
      .filter((g) => g.roomId === roomId && g.delegate && this.current(roomId, g))
      .sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    const preset = state?.preset;
    const presetGrant =
      preset?.enabled && preset.delegate
        ? activeDelegates.find(
            (g) =>
              g.sessionId === preset.delegate!.sessionId &&
              g.epoch === preset.delegate!.epoch &&
              g.membershipEpoch === preset.delegate!.membershipEpoch &&
              g.delegate &&
              g.auto &&
              g.provenance?.presetId === preset.presetId,
          )
        : undefined;
    const otherDelegates = activeDelegates.filter((g) => g !== presetGrant);
    const otherAutoDelegates = otherDelegates.filter((g) => g.auto);
    let mode: "off" | "preset" | "custom";
    if (presetGrant && otherAutoDelegates.length === 0) {
      mode = "preset";
    } else if (activeDelegates.length > 1 || activeDelegates.some((g) => g.auto)) {
      mode = "custom";
    } else {
      mode = "off";
    }
    const unavailableReason = !this.has("work")
      ? "work_module_unavailable"
      : !candidates.some((c) => c.eligible)
        ? "no_eligible_delegate"
        : undefined;
    const auto: RoomAutoView = {
      mode,
      enabled: mode === "preset",
      ...(presetGrant
        ? {
            delegateSessionId: presetGrant.sessionId,
            delegateEpoch: presetGrant.epoch,
            delegateMembershipEpoch: presetGrant.membershipEpoch,
          }
        : {}),
      ...(suggestedDelegate ? { suggestedDelegate } : {}),
      customDelegates:
        mode === "custom" ? activeDelegates.map((g) => g.sessionId) : otherDelegates.map((g) => g.sessionId),
      ...(unavailableReason ? { unavailableReason } : {}),
      candidates,
      affectedActiveWorkCount: 0,
    };
    if (measure) {
      auto.impact = measure(roomId, rollbackSeats(auto));
      auto.affectedActiveWorkCount = auto.impact.affectedActiveWorkCount;
    }
    return { revision: this.roomRevision(roomId), auto };
  }

  applyAutoPreset(
    input: z.output<typeof autoPresetSchema>,
    impactFn?: (roomId: string, sessionIds?: readonly string[]) => RoomAutoImpact,
  ) {
    const { roomId } = input;
    requireThat(this.bus.conversations.get(roomId)?.kind === "room", "unavailable", 404);
    requireThat(this.has("work"), "module_unavailable", 409);

    const { idempotencyKey, ...payload } = input;
    const reqKey = "auto_preset:" + idempotencyKey;
    const reqDigest = sha256(["auto_preset", payload]);
    const prevState = this.roomAccess.get(roomId);
    const existingReceipt = prevState?.requests.find((r) => r.key === reqKey);
    if (existingReceipt) {
      requireThat(existingReceipt.digest === reqDigest, "idempotency_conflict", 409);
      return { ...existingReceipt.result, replayed: true };
    }

    requireThat(input.expectedRevision === this.roomRevision(roomId), "refresh_room_access", 409);
    const beforeView = this.roomAccessView(roomId);
    if (beforeView.auto.mode === "custom" && !input.confirmCustom) {
      throw new Rejected(409, "custom_access_present");
    }

    const targetId = input.enabled ? input.delegateSessionId : undefined;
    if (input.enabled) {
      requireThat(targetId, "delegate_required", 422);
      const cand = beforeView.auto.candidates.find((c) => c.sessionId === targetId);
      if (!cand) {
        if (
          (input.delegateEpoch !== undefined || input.delegateMembershipEpoch !== undefined) &&
          this.bus.sessions.has(targetId)
        ) {
          throw new Rejected(409, "refresh_room_access");
        }
        throw new Rejected(422, "member_not_eligible");
      }
      if (
        (input.delegateEpoch !== undefined && cand.epoch !== input.delegateEpoch) ||
        (input.delegateMembershipEpoch !== undefined && cand.membershipEpoch !== input.delegateMembershipEpoch)
      ) {
        throw new Rejected(409, "refresh_room_access");
      }
      requireThat(cand.eligible, "member_not_eligible", 422);
    }

    const prevPresetId = beforeView.auto.delegateSessionId;
    const toRollback = rollbackSeats(beforeView.auto, targetId);
    const unchanged = input.enabled
      ? beforeView.auto.mode === "preset" && prevPresetId === targetId
      : beforeView.auto.mode === "off" && !prevState?.preset?.enabled;
    const impact = impactFn?.(roomId, toRollback);
    return this.store.command(this.bus, (tx) => {
      const preservedGrants: { sessionId: string; kept: string[] }[] = [];
      const changedSessions = new Set<string>();
      const targetBinding = targetId ? this.bind(roomId, targetId) : undefined;
      const newPresetId = randomUUID();
      for (const sid of toRollback) {
        const prev = this.grant(roomId, sid);
        if (!prev) continue;
        const added = prev.provenance?.presetAdded ?? {};
        const nextAuto = beforeView.auto.mode === "custom" && input.confirmCustom ? false : added.auto ? false : prev.auto;
        let nextDelegate = added.delegate ? false : prev.delegate;
        const nextAccept = prev.accept;
        if (nextAccept || nextAuto) nextDelegate = true;
        const kept: string[] = [];
        if (nextDelegate) kept.push("delegate");
        if (nextAuto) kept.push("auto");
        if (nextAccept) kept.push("accept");
        if (prev.codex?.enabled) kept.push("codex");
        if (kept.length > 0) preservedGrants.push({ sessionId: sid, kept });
        const roles = { delegate: nextDelegate, auto: nextAuto, accept: nextAccept };
        const binding = this.bind(roomId, sid);
        // Releasing a preset changes future control only. Explicit revocation
        // is the sole writer which rotates historical support.
        const nextGrant = buildGrant(roomId, binding, prev, roles, prev.codex, undefined);
        const index = JSON.stringify([roomId, sid]);
        this.store.putRecord(tx, "grants", index, nextGrant);
        put(tx, this.grants, index, nextGrant);
        changedSessions.add(sid);
      }

      if (!unchanged && targetId && targetBinding) {
        const prev = this.grant(roomId, targetId);
        const keepPrevAdded = Boolean(
          prev && prevPresetId === targetId && prev.provenance?.presetId === prevState?.preset?.presetId,
        );
        const presetAdded = keepPrevAdded
          ? {
              delegate: Boolean(prev!.provenance?.presetAdded?.delegate),
              auto: Boolean(prev!.provenance?.presetAdded?.auto),
            }
          : {
              delegate: !prev?.delegate,
              auto: !prev?.auto,
            };
        const roles = { delegate: true, auto: true, accept: prev?.accept ?? false };
        const provenance: GrantProvenance = { presetAdded, presetId: newPresetId };
        const nextGrant = buildGrant(
          roomId,
          targetBinding,
          prev,
          roles,
          prev?.codex,
          provenance,
          false,
        );
        const index = JSON.stringify([roomId, targetId]);
        this.store.putRecord(tx, "grants", index, nextGrant);
        put(tx, this.grants, index, nextGrant);
        changedSessions.add(targetId);
      }

      let nextState: RoomAccessState = prevState ?? { roomId, revision: "initial", requests: [] };
      if (!unchanged) {
        nextState = {
          ...nextState,
          revision: randomUUID(),
          preset: targetBinding
            ? { enabled: true, presetId: newPresetId, delegate: targetBinding }
            : { enabled: false, presetId: prevState?.preset?.presetId ?? newPresetId },
        };
        put(tx, this.roomAccess, roomId, nextState);
      }
      const { revision, auto } = this.roomAccessView(roomId, impactFn);
      const grants = [...this.bus.sessions.keys()].flatMap((id) => this.grant(roomId, id) ?? []);
      const codex = [...this.bus.sessions.keys()].flatMap((id) => this.codexAccess(roomId, id) ?? []);
      const result = {
        revision,
        auto,
        grants,
        codex,
        preservedGrants,
        ...(impact ? { impact } : {}),
      };
      this.saveAccess(tx, withReceipt(nextState, reqKey, reqDigest, result));
      for (const sid of changedSessions) this.bus.moduleChanged("grants", sid, roomId);
      if (!unchanged && !changedSessions.size) this.bus.moduleChanged("grants", roomId, roomId);
      return { ...result, replayed: false };
    });
  }

  roomAutoDefault(roomId: string, actor: Actor): boolean {
    const view = this.roomAccessView(roomId);
    if (view.auto.mode !== "preset" || !view.auto.enabled || !view.auto.delegateSessionId) return false;
    if (actor === "user") return true;
    if (actor !== view.auto.delegateSessionId) return false;
    const g = this.grant(roomId, actor);
    return Boolean(
      g &&
        g.delegate &&
        g.auto &&
        g.epoch === view.auto.delegateEpoch &&
        g.membershipEpoch === view.auto.delegateMembershipEpoch,
    );
  }

  activeRoomAutoPresetId(roomId: string): string | undefined {
    const view = this.roomAccessView(roomId);
    if (view.auto.mode !== "preset" || !view.auto.enabled) return undefined;
    const preset = this.roomAccess.get(roomId)?.preset;
    return preset?.enabled ? preset.presetId : undefined;
  }

  isRoomAutoPresetActive(roomId: string, presetId: string | undefined): boolean {
    if (!presetId) return false;
    return this.activeRoomAutoPresetId(roomId) === presetId;
  }
}
