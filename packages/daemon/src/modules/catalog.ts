import { historyMember } from "./room-audience.js";
import { randomUUID } from "node:crypto";
import { put, type UnitOfWork } from "@keelbay/core";
import { z } from "zod";
import { type Host, requireThat } from "./host.js";
import { HistoryJobs, supportsHistoryIndex } from "./history.js";
import type { ReaderConnection } from "../identity.js";
import {
  fingerprint,
  shareSchema,
  exchangeSchema,
  type Project,
  type Share,
  type GrantSource,
  type Target,
  type Scope,
  type Filter,
  type AccessGrant,
  type Selection,
} from "./catalog-contract.js";
import { ProjectCatalog } from "./catalog-projects.js";
export * from "./catalog-contract.js";
/** Only the signed-in owner creates projects, narrows a source or grants it.
 * A project provides a filter, never membership or access by implication. */
export class Catalog {
  private readonly projectCatalog: ProjectCatalog;
  readonly project: ProjectCatalog["project"];
  readonly setProjectTrustPolicy: ProjectCatalog["setTrustPolicy"];
  readonly revokeProjectTrustPolicy: ProjectCatalog["revokeTrustPolicy"];
  readonly getProjectTrustPolicy: ProjectCatalog["getTrustPolicy"];
  readonly activeProject: ProjectCatalog["activeProject"];
  readonly projectBinding: ProjectCatalog["projectBinding"];
  readonly jobs: HistoryJobs;
  private readonly projects: Map<string, Project>;
  private readonly grants: Map<string, AccessGrant>;
  constructor(readonly host: Host) {
    this.jobs = new HistoryJobs(host);
    this.projects = host.store.records("projects");
    // One identity, claim and revocation per reviewed selection. Upgrade
    // old rows without changing the grant ID, keys, claim or source binding.
    type Single = Omit<AccessGrant, "sources"> & GrantSource;
    const saved = host.store.records<AccessGrant | Single>("historyGrants");
    this.grants = new Map();
    this.projectCatalog = new ProjectCatalog(host, this.projects, this.grants, (id) => this.binding(id));
    this.project = this.projectCatalog.project.bind(this.projectCatalog);
    this.setProjectTrustPolicy = this.projectCatalog.setTrustPolicy.bind(this.projectCatalog);
    this.revokeProjectTrustPolicy = this.projectCatalog.revokeTrustPolicy.bind(this.projectCatalog);
    this.getProjectTrustPolicy = this.projectCatalog.getTrustPolicy.bind(this.projectCatalog);
    this.activeProject = this.projectCatalog.activeProject.bind(this.projectCatalog);
    this.projectBinding = this.projectCatalog.projectBinding.bind(this.projectCatalog);
    const migrated: AccessGrant[] = [];
    for (const [id, row] of saved) {
      if ("sources" in row) {
        this.grants.set(id, row);
      } else {
        const { source, sourceBinding, keys, ...metadata } = row;
        const grant = { ...metadata, sources: [{ source, sourceBinding, keys }] };
        this.grants.set(id, grant);
        migrated.push(grant);
      }
    }
    const legacy = host.store.records<Share>("contextShares");
    if (legacy.size || migrated.length)
      host.store.tx.run((tx) => {
        for (const grant of migrated) host.store.putRecord(tx, "historyGrants", grant.id, grant);
        for (const [id, room] of legacy) {
          const grant = this.roomGrant({ ...room, id: room.id ?? randomUUID() });
          host.store.putRecord(tx, "historyGrants", grant.id, grant);
          put(tx, this.grants, grant.id, grant);
          host.store.removeRecord(tx, "contextShares", id);
        }
      });
  }
  private commit<T>(
    table: string,
    map: Map<string, T>,
    index: string,
    value: T,
    capture?: (tx: UnitOfWork, id: string) => void,
  ) {
    this.host.store.command(this.host.bus, (tx) => {
      this.host.store.putRecord(tx, table, index, value);
      put(tx, map, index, value);
      capture?.(tx, index);
      this.host.bus.moduleChanged("context", index);
    });
    return value;
  }
  target(sessionId: string): Target {
    const s = this.host.bus.sessions.get(sessionId);
    requireThat(s && !s.archivedAt && s.communicationEnabled, "unavailable", 404);
    return { sessionId, epoch: s.bindingEpoch ?? 1 };
  }
  private current(t: Target) {
    const s = this.host.bus.sessions.get(t.sessionId);
    return !!s && !s.archivedAt && s.communicationEnabled && (s.bindingEpoch ?? 1) === t.epoch;
  }
  binding(source: string, recentOnly = false) {
    const { bus } = this.host;
    const c = bus.conversations.get(source);
    if (c?.kind === "room") return fingerprint(["room", source]);
    const session = bus.sessions.get(c ? source.slice(3) : source);
    if (!session?.communicationEnabled || session.archivedAt) return;
    const checkpoint = bus.nativeCheckpoints.get(source);
    const generation = c ? "dm" : recentOnly ? "recent" : (this.host.store.history.generation(source) ?? "initial");
    return fingerprint([
      source,
      session.bindingEpoch ?? 1,
      session.nativeIdentity,
      generation,
      c || (!recentOnly && this.jobs.get(source)) ? undefined : checkpoint?.version,
    ]);
  }
  // Pre-index room sharing is bounded to the live transcript window. A later
  // private backfill must never expand it to older records.
  private roomGrant(room: Share): AccessGrant {
    const source = room.source.sessionId;
    const binding = this.binding(source, true);
    return {
      id: room.id,
      room,
      sources: [{ source, sourceBinding: binding ?? "" }],
      recipient: room.recipient,
      objective: "Recent synced history",
      createdAt: new Date().toISOString(),
      oneTime: false,
      allowLearning: false,
      request: "room:" + room.id,
      preview: room.id,
      state: room.enabled && binding ? "active" : "revoked",
    };
  }
  share(input: z.output<typeof shareSchema>) {
    const { roomId, source, recipient, enabled } = input;
    const previous = this.active(roomId).find((r) => r.source.sessionId === source && r.recipient.sessionId === recipient);
    if (!enabled) {
      requireThat(previous, "unavailable", 404);
      this.revoke(previous.id);
      return { ...previous, enabled: false };
    }
    if (previous) return previous;
    requireThat(source !== recipient, "same_session", 422);
    const room = {
      id: randomUUID(),
      roomId,
      source: this.host.bind(roomId, source),
      recipient: this.host.bind(roomId, recipient),
      enabled,
    };
    const grant = this.roomGrant(room);
    requireThat(grant.state === "active", "unavailable", 404);
    this.commit("historyGrants", this.grants, grant.id, grant);
    return room;
  }
  active(roomId: string) {
    return Array.from(this.grants.values()).flatMap((g) =>
      g.room?.roomId === roomId && this.state(g) === "active" ? [g.room] : [],
    );
  }
  protected describe(input: Selection, ids: string[]) {
    requireThat(input.source || input.refs, "source_required", 422);
    const recipient = this.target(input.recipient);
    const sources = ids.map((source) => {
      requireThat(!input.source || input.source === source, "source_mismatch", 422);
      const sourceBinding = this.binding(source);
      requireThat(sourceBinding && this.projectCatalog.inProject(source, input.projectId), "unavailable", 404);
      return { source, sourceBinding };
    });
    requireThat(sources.length > 0, "source_required", 422);
    if (input.allowLearning)
      requireThat(
        this.host.has("learning") &&
          this.host.bus.sessions.get(input.recipient)?.provider !== "reader" &&
          input.refs?.length === 1 &&
          !input.oneTime &&
          !input.includeFuture,
        "learning_requires_one_fixed_record",
        422,
      );
    const fixed = Number(!!input.refs) + Number(!!input.all) + Number(!!(input.from || input.until));
    requireThat(
      fixed === 1 && (!input.includeFuture || (input.all && !input.oneTime)) && (!input.oneTime || !input.allowLearning),
      "choose_one_scope",
      422,
    );
    requireThat(!input.expiresAt || Date.parse(input.expiresAt) > Date.now(), "expired", 422);
    if (input.from || input.until)
      requireThat(input.from && input.until && Date.parse(input.from) < Date.parse(input.until), "invalid_time_range", 422);
    return { sources, recipient };
  }
  protected disclosureVersion(input: Selection, ids: ReadonlySet<string>) {
    return fingerprint([
      input.projectId && this.projects.get(input.projectId)?.revision,
      [...this.grants.values()]
        .filter((g) => g.recipient.sessionId === input.recipient && g.sources.some((s) => ids.has(s.source)))
        .map((g) => [g.id, this.state(g)]),
    ]);
  }
  protected publish(
    input: Selection,
    preview: string,
    command: string,
    review: () => Pick<AccessGrant, "sources" | "recipient">,
    capture?: (tx: UnitOfWork, id: string) => void,
  ) {
    const existing = [...this.grants.values()].find((g) => !g.room && g.request === command);
    if (existing) {
      requireThat(existing.preview === preview && existing.selectionDigest === fingerprint(input), "idempotency_conflict");
      return this.ownerView(existing);
    }
    const { sources, recipient } = review();
    const grant: AccessGrant = {
      sources,
      recipient,
      selectionDigest: fingerprint(input),
      id: randomUUID(),
      projectId: input.projectId,
      objective: input.objective,
      createdAt: new Date().toISOString(),
      oneTime: !!input.oneTime,
      allowLearning: !!input.allowLearning,
      expiresAt: input.expiresAt,
      request: command,
      preview,
      state: input.oneTime ? "offered" : "active",
    };
    this.commit("historyGrants", this.grants, grant.id, grant, (tx, grantId) => {
      capture?.(tx, grantId);
      // Gate 6 Atomic Downgrade Fence (room privacy boundary): any outbound cross-room share from a `personal_team` room
      // to an external reader or non-member atomically downgrades the room to `shared_boundary` inside THIS tx.
      const recSession = this.host.bus.sessions.get(recipient.sessionId);
      for (const part of sources) {
        const conv = this.host.bus.conversations.get(part.source);
        if (conv?.kind !== "room" || conv.trustTopology !== "personal_team") continue;
        const isInternalOwnerMember =
          Boolean(recSession && !recSession.archivedAt && recSession.provider !== "reader") &&
          Boolean(this.host.member(part.source, recipient.sessionId));
        if (!isInternalOwnerMember) {
          this.host.downgradePersonalTeam(tx, part.source, "cross_room_share");
        }
      }
    });
    return this.ownerView(grant);
  }
  private state(g: AccessGrant) {
    if (g.state === "revoked" || g.state === "finished") return g.state;
    if (g.expiresAt && Date.parse(g.expiresAt) <= Date.now()) return "expired";
    if (
      g.room &&
      (!this.host.current(g.room.roomId, g.room.source) ||
        !this.host.current(g.room.roomId, g.room.recipient) ||
        this.host.member(g.room.roomId, g.recipient.sessionId)?.historyScope === "none")
    )
      return "invalidated";
    if (
      !g.room &&
      g.request.startsWith("auto:") &&
      g.sources.some((part) => {
        const conv = this.host.bus.conversations.get(part.source);
        if (conv?.kind !== "room") return false;
        const m = this.host.member(part.source, g.recipient.sessionId);
        return !m || m.historyScope === "none";
      })
    )
      return "invalidated";
    if (
      !this.current(g.recipient) ||
      !g.sources.length ||
      g.sources.some(
        (part) =>
          !part.sourceBinding ||
          this.binding(part.source, !!g.room) !== part.sourceBinding ||
          !this.projectCatalog.inProject(part.source, g.projectId),
      )
    )
      return "invalidated";
    return g.state;
  }
  private view(g: AccessGrant) {
    const includeFuture = g.sources.some((part) => !part.keys);
    return {
      id: g.id,
      source: g.sources.length === 1 ? g.sources[0]!.source : undefined,
      sources: g.sources.map((part) => part.source),
      recipient: g.recipient.sessionId,
      objective: g.objective,
      createdAt: g.createdAt,
      expiresAt: g.expiresAt,
      state: this.state(g),
      count: includeFuture ? undefined : g.sources.reduce((sum, part) => sum + part.keys!.length, 0),
      includeFuture,
      roomId: g.room?.roomId,
      projectId: g.projectId,
      oneTime: g.oneTime,
      allowLearning: g.allowLearning,
    };
  }
  // Only the owner UI distinguishes background learning from a handoff.
  // The session-facing handoff and reader protocol remain unchanged.
  private ownerView(g: AccessGrant) {
    return { ...this.view(g), automatic: this.isAutoGrant(g.id) };
  }
  // The lookup's actual grant must survive. An alternate grant cannot
  // replace it. A different reader needs independent coverage of the
  // whole fixed selection, never a partial or one-time match.
  allowsHistory(ref: string, actor: string) {
    const parents = this.host.store.provenance.parents(ref);
    return (
      parents.length > 0 &&
      parents.every((key) => {
        const g = key.startsWith("grant:") && this.grants.get(key.slice(6));
        if (!g || !this.host.checkOnce(g, () => this.state(g) === "active")) return false;
        if (actor === g.recipient.sessionId) return true;
        if (g.oneTime || g.room) return false;
        return g.sources.every((part) => {
          const keys = part.keys;
          if (!keys?.length) return false;
          for (const other of this.grants.values()) {
            if (other.recipient.sessionId !== actor || other.room || other.oneTime || other.projectId !== g.projectId) continue;
            if (!this.host.checkOnce(other, () => this.state(other) === "active")) continue;
            if (
              other.sources.some(
                (s) =>
                  s.source === part.source &&
                  s.sourceBinding === part.sourceBinding &&
                  keys.every((k) => !s.keys || s.keys.includes(k)),
              )
            )
              return true;
          }
          return false;
        });
      })
    );
  }
  grantRecipient(id: string) {
    const grant = this.grants.get(id);
    requireThat(grant, "unavailable", 404);
    return grant.recipient;
  }
  /** Live Catalog validity check (`active` or unclaimed `offered`) used by Host trust topology guards. */
  isGrantLive(id: string): boolean {
    const grant = this.grants.get(id);
    if (!grant) return false;
    const st = this.state(grant);
    return st === "active" || st === "offered";
  }
  revoke(id: string) {
    const grant = this.grants.get(id);
    requireThat(grant, "unavailable", 404);
    if (grant.state === "finished" || grant.state === "revoked") return this.ownerView(grant);
    return this.ownerView(this.commit("historyGrants", this.grants, id, { ...grant, state: "revoked" }));
  }

  /** Active projects containing `source`. */
  activeProjectsForSource(source: string): string[] {
    const out: string[] = [];
    for (const p of this.projects.values()) {
      if (!p.archived && p.sources.includes(source)) out.push(p.id);
    }
    return out.sort();
  }

  /**
   * Internal transaction-safe helper used by owner-enabled auto-capture to mint
   * a standard immutable single-record learning grant without widening boundaries.
   * Never re-mints an explicitly revoked auto-grant for the same record.
   */
  issueAutoLearningGrant(
    tx: UnitOfWork,
    input: { source: string; key: string; recipient: string; projectId?: string; objective?: string },
  ): string | undefined {
    if (!this.host.has("learning")) return undefined;
    const session = this.host.bus.sessions.get(input.recipient);
    if (!session || session.archivedAt || !session.communicationEnabled || session.provider === "reader") {
      return undefined;
    }
    const sourceBinding = this.binding(input.source);
    if (!sourceBinding || !this.projectCatalog.inProject(input.source, input.projectId)) return undefined;
    const conv = this.host.bus.conversations.get(input.source);
    if (conv?.kind === "room") {
      const m = this.host.member(input.source, input.recipient);
      if (!m || m.historyScope === "none") return undefined;
    }
    const request = "auto:" + fingerprint([input.source, sourceBinding, input.key, input.recipient, input.projectId ?? ""]);
    const existing = [...this.grants.values()].find((g) => !g.room && g.request === request);
    if (existing) {
      return this.state(existing) === "active" ? existing.id : undefined;
    }
    const recipient = { sessionId: input.recipient, epoch: session.bindingEpoch ?? 1 };
    const sources = [{ source: input.source, sourceBinding, keys: [input.key] }];
    const preview = fingerprint(["auto_capture/v1", recipient, sources, input.projectId ?? ""]);
    const grant: AccessGrant = {
      id: randomUUID(),
      sources,
      recipient,
      selectionDigest: preview,
      projectId: input.projectId,
      objective: input.objective ?? "Automatic memory capture",
      createdAt: new Date().toISOString(),
      oneTime: false,
      allowLearning: true,
      request,
      preview,
      state: "active",
    };
    this.host.store.putRecord(tx, "historyGrants", grant.id, grant);
    put(tx, this.grants, grant.id, grant);
    this.host.bus.moduleChanged("context", grant.id);
    return grant.id;
  }
  private readerClaim(g: AccessGrant) {
    // Old rows lack a connection ID. Only a dedicated read-only identity
    // rules out an original direct session claim. Do not infer from a key.
    return g.claimedBy === undefined
      ? this.host.bus.sessions.get(g.recipient.sessionId)?.adapterId === "paired-reader"
      : g.claimedBy !== null;
  }
  private holds(g: AccessGrant, reader?: ReaderConnection) {
    if (!g.oneTime || g.state === "offered") return true;
    return reader ? g.claimedBy === reader.id : !this.readerClaim(g);
  }
  handoffs(actor: string, reader?: ReaderConnection) {
    return [...this.grants.values()]
      .filter((g) => g.recipient.sessionId === actor && this.holds(g, reader) && ["active", "offered"].includes(this.state(g)))
      .map((g) => this.view(g));
  }
  exchange(actor: string, input: z.infer<typeof exchangeSchema>, reader?: ReaderConnection) {
    const grant = this.grants.get(input.handoffId);
    requireThat(
      grant && grant.oneTime && grant.recipient.sessionId === actor && this.current(grant.recipient),
      "unavailable",
      404,
    );
    const claim = fingerprint([actor, grant.id, input.idempotencyKey]);
    const state = this.state(grant);
    if (input.action === "finish") {
      requireThat(grant.claim === claim && this.holds(grant, reader), "unavailable", 404);
      if (state === "finished") return this.view(grant);
      requireThat(state === "active", "unavailable", 404);
      return this.view(this.commit("historyGrants", this.grants, grant.id, { ...grant, state: "finished" }));
    }
    if (state === "active" && grant.claim === claim) {
      if (this.holds(grant, reader)) return this.view(grant);
      // Only a freshly paired sole reader of that identity may resume its
      // own request after disconnect. Never take over a direct assignment.
      requireThat(reader?.mayResume && this.readerClaim(grant), "unavailable", 404);
    } else requireThat(state === "offered" && !grant.claim, "unavailable", 404);
    return this.view(
      this.commit("historyGrants", this.grants, grant.id, {
        ...grant,
        state: "active",
        claim,
        claimedBy: reader?.id ?? null,
      }),
    );
  }

  // Only terminal grant states are independent of the clock, membership
  // and project bindings. A temporary loss of access can still be reversed.
  learningEnded(id: string) {
    const grant = this.grants.get(id);
    return !grant || !grant.allowLearning || grant.state === "finished" || grant.state === "revoked";
  }
  learningRevoked(id: string) {
    return this.learningEnded(id) || ["expired", "invalidated"].includes(this.state(this.grants.get(id)!));
  }
  /** True when `id` refers to an automatically minted learning grant (vs an explicit manual owner grant). */
  isAutoGrant(id: string): boolean {
    const grant = this.grants.get(id);
    return Boolean(grant && !grant.room && grant.request.startsWith("auto:"));
  }
  /** Lightweight metadata view of a grant without reading source message content. */
  grantMeta(id: string):
    | {
        id: string;
        source: string;
        key?: string;
        recipient: string;
        epoch: number;
        projectId?: string;
        allowLearning: boolean;
        isAuto: boolean;
        state: ReturnType<Catalog["state"]>;
      }
    | undefined {
    const grant = this.grants.get(id);
    if (!grant) return undefined;
    const part = grant.sources[0];
    if (!part) return undefined;
    return {
      id: grant.id,
      source: part.source,
      key: part.keys?.[0],
      recipient: grant.recipient.sessionId,
      epoch: grant.recipient.epoch,
      projectId: grant.projectId,
      allowLearning: grant.allowLearning,
      isAuto: this.isAutoGrant(grant.id),
      state: this.state(grant),
    };
  }
  /** Return grants from `grantIds` that cover `(source, key)` for per-key revocation checks. */
  grantsCoveringKey(grantIds: readonly string[], source: string, key: string): string[] {
    const out: string[] = [];
    for (const gid of grantIds) {
      const g = this.grants.get(gid);
      if (!g) continue;
      if (g.sources.some((s) => s.source === source && (!s.keys || s.keys.includes(key)))) out.push(gid);
    }
    return out;
  }
  learningGrants(actor: string) {
    const byOrigin = new Map<string, string[]>();
    for (const g of this.grants.values()) {
      const part = g.sources[0];
      if (
        g.recipient.sessionId !== actor ||
        !g.allowLearning ||
        g.oneTime ||
        !part ||
        g.sources.length !== 1 ||
        part.keys?.length !== 1 ||
        this.state(g) !== "active"
      )
        continue;
      const origin = fingerprint([part.source, part.sourceBinding, part.keys[0]]);
      const entries = byOrigin.get(origin) ?? [];
      entries.push(g.id);
      byOrigin.set(origin, entries);
    }
    return byOrigin;
  }
  protected approvedLearningSource(id: string) {
    const grant = this.grants.get(id);
    requireThat(
      grant &&
        grant.allowLearning &&
        !grant.oneTime &&
        grant.sources.length === 1 &&
        grant.sources[0]?.keys?.length === 1 &&
        this.state(grant) === "active",
      "learning_source_unavailable",
      404,
    );
    return { ...grant, ...grant.sources[0]! };
  }

  // A room request must use direct membership, never a grant selected
  // because it happens to cover the same message.
  protected memberRoute(actor: string, source: string): Scope | undefined {
    const member = historyMember(this.host, source, actor);
    if (!member) return;
    return { source, authority: "member:" + (member.membershipEpoch ?? 1) };
  }

  protected boundScope(actor: string, scope: Scope): Scope {
    return {
      ...scope,
      authority: fingerprint([
        scope.authority,
        this.binding(scope.source, !!scope.roomId),
        actor,
        this.host.bus.sessions.get(actor)?.bindingEpoch ?? 1,
      ]),
    };
  }

  scopes(actor: string, filter: Filter, reader?: ReaderConnection): Scope[] {
    const { bus } = this.host;
    const scopes: Scope[] = [];
    const append = (route: Scope) => {
      if ((filter.source && route.source !== filter.source) || !this.projectCatalog.inProject(route.source, filter.projectId))
        return;
      if (actor !== "user" && filter.projectId && !route.grantId) return;
      if (filter.roomId && route.source !== filter.roomId && route.roomId !== filter.roomId) return;
      if (filter.handoffId && route.grantId !== filter.handoffId) return;
      if (!this.binding(route.source)) return;
      scopes.push(filter.projectId && !route.projectId ? { ...route, projectId: filter.projectId } : route);
    };
    if (actor === "user") {
      for (const source of [...bus.conversations.keys(), ...bus.sessions.keys()]) append({ source, authority: "owner" });
    } else {
      const target = this.target(actor);
      append({ source: actor, authority: "own" });
      append({ source: "dm_" + actor, authority: "own" });
      for (const r of bus.activeRoomsForSession(actor)) {
        const route = this.memberRoute(actor, r.id);
        if (route) append(route);
      }
      const requested = filter.handoffId ? this.grants.get(filter.handoffId) : undefined;
      const grants = filter.handoffId ? (requested ? [requested] : []) : this.grants.values();
      for (const g of grants) {
        if (g.recipient.sessionId !== actor || this.state(g) !== "active" || g.recipient.epoch !== target.epoch) continue;
        if (filter.projectId && filter.projectId !== g.projectId) continue;
        if (g.oneTime && (g.id !== filter.handoffId || !this.holds(g, reader))) continue;
        for (const part of g.sources)
          append({
            source: part.source,
            roomId: g.room?.roomId,
            ...(g.projectId ? { projectId: g.projectId } : {}),
            authority: "grant:" + g.id,
            keys: part.keys,
            grantId: g.id,
            allowLearning: g.allowLearning,
          });
      }
    }
    return scopes.map((scope) => this.boundScope(actor, scope));
  }
  *futureReaders() {
    for (const g of this.grants.values()) {
      if (g.oneTime || !g.sources.some(s => !s.keys) || this.state(g) !== "active") continue;
      for (const part of g.sources) {
        if (!part.keys) yield { source: part.source, reader: g.recipient.sessionId };
      }
    }
  }
  overview() {
    const sources = [...this.host.bus.sessions.values()]
      .filter((s) => !s.archivedAt)
      .map((s) => ({
        id: s.id,
        title: s.displayName,
        provider: s.provider,
        nativeIdentity: s.nativeIdentity,
        workdir: s.workdir,
        epoch: s.bindingEpoch ?? 1,
        enabled: s.communicationEnabled,
        canIndex: supportsHistoryIndex(s),
        index: this.jobs.get(s.id),
      }));
    return {
      sources,
      eventSeq: this.host.bus.events.at(-1)?.seq ?? 0,
      // A history picker must not depend on the timing of the chat SSE
      // refresh. Use this same owner catalog for rooms, DMs and sessions.
      conversations: [...this.host.bus.conversations.values()]
        .filter((c) => !!this.binding(c.id))
        .map(({ id, kind, title }) => ({ id, kind, title })),
      projects: [...this.projects.values()].map(({ linkedAt: _, ...view }) => view),
      grants: [...this.grants.values()].map((g) => this.ownerView(g)),
    };
  }
}
