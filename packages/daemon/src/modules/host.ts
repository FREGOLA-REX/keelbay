import { historyMember } from "./room-audience.js";
import {
  CONTEXT_RENDER_CONTRACT_VERSION,
  ContextCompiler,
  SupplyProjectionCache,
  type CompiledSupply,
  type SupplementHandler,
} from "./context-compiler.js";
import { createHash } from "node:crypto";
import { RetrievalIndex } from "./retrieval.js";
import { localChannels, type SemanticChannels } from "./semantic.js";
import type { ReaderConnection } from "../identity.js";
import { decide, remember, type RoomTrustTopology, type Session, type UnitOfWork } from "@keelbay/core";
import {
  isMemorySqlitePath,
  type AppliedCheck,
  type Artifact,
  type ReadRange,
  type RequiredOriginal,
  type Delivery,
  type MemoryBus,
  type Message,
  type SqliteSnapshotStore,
} from "@keelbay/core/node";
import {
  Rejected,
  requireThat,
  type FetchHistory,
  type LineageCheck,
  type AgentDirectory,
  type SupplyScope,
  authority,
  flaggedRefs,
  requiredOriginal,
  type Supply,
  type TurnOrigin,
  type Actor,
  type Plugin,
} from "./host-contract.js";
import { ToolCatalog } from "./tool-catalog.js";
import { RoomGrants } from "./room-grants.js";
export * from "./host-contract.js";
export interface HostServiceMap {
  context: import("./context.js").Context;
  work: import("./work.js").WorkService;
  learning: import("./learning/registry.js").Registry;
  memory: import("./learning/memory-maintainer.js").MemoryMaintainer;
  semantic: import("./semantic.js").SemanticChannels;
  "replay-evaluator": import("./learning/replay.js").ReplayEvaluator;
  "sandbox-guard": import("./learning/sandbox-guard.js").SandboxGuardService;
  "blind-drafts": import("./work-blind.js").BlindDraftPort;
  "handoff-brief": import("./handoff-brief.js").HandoffBriefService;
}

/** Assembly and delegation scope for trusted in-process modules. No agent-supplied code. */
export class Host {
  private readonly mounted = new Map<string, { plugin: Plugin; dispose?: () => void }>();
  private readonly directory: ToolCatalog;
  readonly tool: ToolCatalog["tool"];
  readonly readTools: ToolCatalog["readTools"];
  readonly onCatalogChange: ToolCatalog["onCatalogChange"];
  readonly catalogRevision: ToolCatalog["catalogRevision"];
  readonly toolNames: ToolCatalog["toolNames"];
  readonly toolContractDigest: ToolCatalog["toolContractDigest"];
  readonly catalog: ToolCatalog["catalog"];
  private readonly roomGrants: RoomGrants;
  readonly member: RoomGrants["member"];
  readonly bind: RoomGrants["bind"];
  readonly current: RoomGrants["current"];
  readonly grant: RoomGrants["grant"];
  readonly canDelegate: RoomGrants["canDelegate"];
  readonly canAccept: RoomGrants["canAccept"];
  readonly codexAccess: RoomGrants["codexAccess"];
  readonly authorize: RoomGrants["authorize"];
  readonly roomRevision: RoomGrants["roomRevision"];
  readonly roomAccessView: RoomGrants["roomAccessView"];
  readonly applyAutoPreset: RoomGrants["applyAutoPreset"];
  readonly roomAutoDefault: RoomGrants["roomAutoDefault"];
  readonly activeRoomAutoPresetId: RoomGrants["activeRoomAutoPresetId"];
  readonly isRoomAutoPresetActive: RoomGrants["isRoomAutoPresetActive"];
  private readonly services = new Map<string, unknown>();
  private retrievalCache?: RetrievalIndex;
  retrievalIndex(): RetrievalIndex {
    if (!this.retrievalCache) {
      const dbPath =
        this.store.path && !isMemorySqlitePath(this.store.path) ? this.store.path + ".retrieval.db" : undefined;
      this.retrievalCache = new RetrievalIndex(dbPath);
      this.store.beforeClose(() => this.retrievalCache?.close());
    }
    this.retrievalCache.syncEpoch(this.store.provenance.epoch, () => {
      this.service<SemanticChannels>("semantic")?.clearCache?.();
    });
    return this.retrievalCache;
  }
  private readonly guards = new Map<string, (ref: string, delivery: Delivery, purpose: "send" | "history") => boolean>();
  private readonly preflights = new Map<string, (ref: string) => boolean>();
  private readonly jobs = new Map<string, (() => Promise<void>)[]>();
  private installing = "";
  private readonly supplements = new Map<string, SupplementHandler>();
  /** Per-Host isolated bounded LRU projection cache (never shared statically across runtimes). */
  private readonly supplyCache = new SupplyProjectionCache();
  clearSupplyCache() {
    this.supplyCache.clear();
  }
  supplyCacheStats() {
    return this.supplyCache.stats();
  }
  // Every provenance reference has one authority. Original learning versions
  // are unprefixed UUIDs. An absent or unloaded authority fails closed.
  private readonly authorities = new Map<string, LineageCheck>();
  lineage(allow: LineageCheck, namespace = "") {
    requireThat(!this.authorities.has(namespace), "duplicate_lineage_authority");
    this.authorities.set(namespace, allow);
    return () => {
      this.authorities.delete(namespace);
    };
  }
  allowedParents(actor: string, parents: string[], roomId?: string) {
    return (
      actor === "user" ||
      !parents.length ||
      this.withinRead(() =>
        parents.every((p) => {
          const prefix = p.slice(0, Math.max(0, p.indexOf(":")));
          return this.authorities.get(prefix)?.(p, actor, roomId, parents) === true;
        }),
      )
    );
  }
  // A new instruction or response can disclose previously available
  // material. Never infer that the session forgot it between turns.
  prior(actor: Actor) {
    if (actor === "user") return [];
    return this.store.provenance.prior(actor, this.bus.sessions.get(actor)?.bindingEpoch ?? 1);
  }
  origins(author: string, epoch: number, at: string) {
    const time = Date.parse(at);
    return this.store.provenance.prior(author, epoch, Number.isFinite(time) ? new Date(time).toISOString() : "9999");
  }
  messageOrigins(m: Message) {
    const author = this.bus.participants.get(m.senderId)?.sessionId;
    return author ? this.store.provenance.messageOrigins(author, m) : (m.derivedFrom ?? []);
  }
  canSupplyMessage(actor: string, m: Message) {
    return actor === "user" || this.allowedParents(actor, this.messageOrigins(m), m.conversationId);
  }
  lastForeground = 0;
  private readonly foregroundListeners = new Set<() => void>();
  onForeground(cb: () => void) {
    this.foregroundListeners.add(cb);
    return () => {
      this.foregroundListeners.delete(cb);
    };
  }
  foreground() {
    this.lastForeground = Date.now();
    for (const cb of this.foregroundListeners) cb();
  }
  private get agentHistory() {
    return this.service<{ readonly agentHistory: AgentDirectory }>("learning")?.agentHistory;
  }
  agentPin(actor: string) {
    return this.has("agents") ? this.agentHistory?.pin(actor) : undefined;
  }
  agentAttribution(pin: string) {
    return this.agentHistory?.attribution(pin);
  }
  supplement(handler: SupplementHandler) {
    this.supplements.set(this.installing, handler);
  }
  workOutputOrigin(version: string, actor: string, roomId: string, recipients: ReadonlySet<string>) {
    const learning = this.service<import("./learning/registry.js").Registry>("learning");
    return learning?.outputs.origin(version, actor, roomId, recipients) ?? version;
  }
  canSupplyResource(scope: SupplyScope, version: string) {
    if (!scope.recipients) return true;
    const origin = scope.workId && scope.roomId
      ? this.workOutputOrigin(version, scope.actor, scope.roomId, scope.recipients)
      : version;
    for (const actor of scope.recipients) if (!this.allowedParents(actor, [origin], scope.roomId)) return false;
    return true;
  }
  validateRequiredSupply(required: Supply[] = []) {
    if (!required.length) return;
    ContextCompiler.validateRequired(required);
  }
  private computeSupplyMinExpiresAtMs(scope: SupplyScope, required: Supply[], compiled: CompiledSupply): number | null {
    const now = Date.now();
    let minExp = Infinity;
    const foldIso = (iso: string | undefined): boolean => {
      if (!iso) return true;
      const ms = Date.parse(iso);
      if (!Number.isFinite(ms) || ms <= now) return false;
      if (ms < minExp) minExp = ms;
      return true;
    };

    const learning = this.service<import("./learning/registry.js").Registry>("learning");
    const grants = this.store.records<{
      id?: string;
      state?: string;
      expiresAt?: string;
      recipient?: { sessionId: string };
      sources?: { source: string }[];
    }>("historyGrants");

    // 1) Check every supplied resource, `more` directory entry, mandatory `required` version,
    //    and derived `parents`/`promotedFrom`/`transferFrom` lineage + supporting grants (cycle-safe).
    const checkedVersionIds = new Set<string>();
    const visitVersion = (versionId: string): boolean => {
      if (checkedVersionIds.has(versionId)) return true;
      checkedVersionIds.add(versionId);
      if (!learning) return false;
      const v = learning.version(versionId);
      if (!v) return false;
      if (!foldIso(v.expiresAt)) return false;
      for (const gid of v.grants) {
        const g = grants.get(gid);
        if (g && !foldIso(g.expiresAt)) return false;
      }
      for (const parent of v.parents) {
        if (parent.startsWith("grant:")) {
          const pg = grants.get(parent.slice(6));
          if (pg && !foldIso(pg.expiresAt)) return false;
        } else if (learning.version(parent)) {
          if (!visitVersion(parent)) return false;
        }
      }
      if (v.promotedFrom?.version && learning.version(v.promotedFrom.version)) {
        if (!visitVersion(v.promotedFrom.version)) return false;
      }
      if (v.transferFrom && learning.version(v.transferFrom)) {
        if (!visitVersion(v.transferFrom)) return false;
      }
      // Also inspect active AgentHistory mount grants when supplied through an agent mount.
      if (v.mode === "memory" || v.mode === "individual") {
        const mounts = learning.agentHistory.candidates(scope.actor, scope.agentPin, v.mode);
        const mount = mounts?.get(v.assetId);
        if (mount) {
          if (!mount.valid()) return false;
          for (const gid of mount.grants) {
            const g = grants.get(gid);
            if (g && !foldIso(g.expiresAt)) return false;
          }
        }
      }
      return true;
    };
    const itemsToCheck: { version: string; module: string }[] = [
      ...required,
      ...compiled.resources,
      ...compiled.more,
    ];
    for (const item of itemsToCheck) {
      if (!visitVersion(item.version)) return null;
    }

    // 2) Fold wall-clock expiry of any active historyGrants targeting this actor, any `scope.recipients`,
    //    or originating from this room (covers both grant-backed visibility and topology transitions).
    for (const g of grants.values()) {
      if (!g || g.state === "revoked" || g.state === "finished" || !g.expiresAt) continue;
      const recSid = g.recipient?.sessionId;
      const touchesActor = recSid === scope.actor || Boolean(recSid && scope.recipients?.has(recSid));
      const touchesRoom = Boolean(scope.roomId && g.sources?.some((s) => s.source === scope.roomId));
      if (!touchesActor && !touchesRoom) continue;
      const ms = Date.parse(g.expiresAt);
      if (!Number.isFinite(ms)) return null;
      if (ms > now && ms < minExp) minExp = ms;
    }

    // 3) Fold active ProjectTrustPolicy wall-clock expirations touching `scope.projectId` or `scope.roomId`.
    const projects = this.store.records<{
      id: string;
      archived?: boolean;
      sources?: string[];
      trustPolicy?: { expiresAt?: string; revokedAt?: string };
    }>("projects");
    for (const p of projects.values()) {
      if (!p || p.archived || !p.trustPolicy || p.trustPolicy.revokedAt || !p.trustPolicy.expiresAt) continue;
      const relevant =
        (scope.projectId && p.id === scope.projectId) ||
        (scope.roomId && p.sources?.includes(scope.roomId));
      if (!relevant) continue;
      const ms = Date.parse(p.trustPolicy.expiresAt);
      if (!Number.isFinite(ms)) return null;
      if (ms > now && ms < minExp) minExp = ms;
    }

    // 4) Fold earliest future `expiresAt` across any active memory/individual versions for this workspace
    //    so a non-cached or newly expiring version never outlives its wall-clock boundary.
    if (learning) {
      for (const mem of learning.activeMemories()) {
        if (!mem.expiresAt) continue;
        const ms = Date.parse(mem.expiresAt);
        if (!Number.isFinite(ms)) return null;
        if (ms > now && ms < minExp) minExp = ms;
      }
    }

    return minExp;
  }

  supply(scope: SupplyScope, required: Supply[] = []) {
    if (!this.has("learning") || (!this.supplements.size && !required.length))
      return { resources: [] as Supply[], more: [] as Pick<Supply, "module" | "version" | "kind" | "topic">[] };
    const startEpoch = this.store.provenance.epoch;
    const semanticRev = localChannels(this)?.revision ?? 0;
    const learningPolicyRev =
      this.service<import("./learning/registry.js").Registry>("learning")?.runtime.policy.revision ?? 0;
    const session = this.bus.sessions.get(scope.actor);
    const bindingEpoch = session?.bindingEpoch ?? 1;
    const membershipEpoch = scope.roomId ? (this.member(scope.roomId, scope.actor)?.membershipEpoch ?? 0) : 0;
    const topology = scope.roomId ? this.roomTrustTopology(scope.roomId) : "shared_boundary";
    const keyPayload = [
      CONTEXT_RENDER_CONTRACT_VERSION,
      this.bus.workspaceId,
      startEpoch,
      semanticRev,
      learningPolicyRev,
      scope.actor,
      bindingEpoch,
      membershipEpoch,
      topology,
      scope.roomId ?? "",
      scope.projectId ?? "",
      scope.workId ?? "",
      scope.attemptId ?? "",
      scope.agentPin ?? "",
      scope.query,
      scope.planning
        ? [[...scope.planning.roles].sort(), [...scope.planning.tools].sort()]
        : null,
      scope.recipients ? [...scope.recipients].sort() : null,
      scope.requiredResources ? [...scope.requiredResources] : null,
      this.toolContractDigest(scope.actor, this.toolNames(scope.actor)),
      required.map((r) => [r.version, r.hash, r.module]),
    ];
    const cacheKey = createHash("sha256").update(JSON.stringify(keyPayload)).digest("hex");
    return ContextCompiler.compileMaybeAsync(scope, required, this.supplements, {
      cache: this.supplyCache,
      key: cacheKey,
      resolveExpiry: (compiled) => {
        if (this.store.isClosed) return null;
        if (this.store.provenance.epoch !== startEpoch) return null;
        if ((localChannels(this)?.revision ?? 0) !== semanticRev) return null;
        const livePolicyRev =
          this.service<import("./learning/registry.js").Registry>("learning")?.runtime.policy.revision ?? 0;
        if (livePolicyRev !== learningPolicyRev) return null;
        return this.computeSupplyMinExpiresAtMs(scope, required, compiled);
      },
    });
  }

  private externalReaderCheck?: (sessionId: string) => boolean;
  setExternalReaderCheck(check: (sessionId: string) => boolean) {
    this.externalReaderCheck = check;
  }

  /** Single authoritative external-reader predicate (`a11y-check-SEAT-READER-BYPASS`):
   * covers both dedicated `provider === "reader"` sessions and local member seats with an active or
   * owner-confirmed pending external reader (`connections > 0 || pending > 0`). */
  isExternalReaderSession(session: Session | string | undefined): boolean {
    const s = typeof session === "string" ? this.bus.sessions.get(session) : session;
    if (!s || s.archivedAt) return false;
    return s.provider === "reader" || this.externalReaderCheck?.(s.id) === true;
  }

  /** Canonical room trust & policy boundary tuple bound into work preview/selection digests (`a11y-check-PREVIEW-EPOCH`). */
  roomBoundaryState(roomId: string) {
    return {
      policyEpoch: this.store.provenance.epoch,
      trustTopology: this.roomTrustTopology(roomId),
      roomAccessRevision: this.roomRevision(roomId),
      roomPolicyRevision: this.bus.roomState.get(roomId)?.policyRevision ?? "0",
    };
  }

  /** Effective room trust topology (room privacy boundary): strictly fail-closed `"shared_boundary"` unless
   * explicitly declared `"personal_team"` with zero active external readers and zero active outbound cross-room shares. */
  roomTrustTopology(roomId: string | undefined): RoomTrustTopology {
    if (!roomId) return "shared_boundary";
    const conv = this.bus.conversations.get(roomId);
    if (!conv || conv.kind !== "room" || conv.trustTopology !== "personal_team") return "shared_boundary";
    if (this.hasActiveExternalReader(roomId) || this.hasOutboundCrossRoomShare(roomId)) {
      return "shared_boundary";
    }
    return "personal_team";
  }

  hasActiveExternalReader(roomId: string): boolean {
    return this.bus.memberships.some((m) => {
      if (m.conversationId !== roomId || m.leftAt) return false;
      const sid = this.bus.participants.get(m.participantId)?.sessionId;
      const s = sid ? this.bus.sessions.get(sid) : undefined;
      return this.isExternalReaderSession(s);
    });
  }

  hasOutboundCrossRoomShare(roomId: string): boolean {
    const grants = this.store.records<{
      id?: string;
      state?: string;
      request?: string;
      projectId?: string;
      expiresAt?: string;
      room?: { roomId: string };
      recipient?: { sessionId: string; epoch: number };
      sources?: { source: string }[];
    }>("historyGrants");
    const projects = this.store.records<{ id: string; archived?: boolean; sources?: string[] }>("projects");
    const ctx = this.service("context") as { isGrantLive?: (id: string) => boolean } | undefined;
    const now = Date.now();
    for (const g of grants.values()) {
      if (!g || g.room || g.state === "revoked" || g.state === "finished") continue;
      // Internal `auto:` learning grants dynamically invalidate in Catalog upon `leaveRoom` and are never cross-room shares.
      if (g.request?.startsWith("auto:")) continue;
      if (g.expiresAt && Date.parse(g.expiresAt) <= now) continue;
      if (!g.sources?.some((s) => s.source === roomId)) continue;
      const recSid = g.recipient?.sessionId;
      if (!recSid) return true;
      const recSess = this.bus.sessions.get(recSid);
      if (!recSess || recSess.archivedAt) continue;
      // Rebound session: monotonic `bindingEpoch` changed so old-epoch grants are permanently invalidated.
      if (g.recipient?.epoch !== undefined && (recSess.bindingEpoch ?? 1) !== g.recipient.epoch) continue;
      // Project-scoped grants become permanently invalid if the project is archived or removed the room.
      if (g.projectId) {
        const proj = projects.get(g.projectId);
        if (!proj || proj.archived || !proj.sources?.includes(roomId)) continue;
      }
      // When recipient communication is enabled, defer to Catalog's live validity state (`sourceBinding`, etc.).
      // (When communication is merely toggled off, keep treating a valid matching-epoch external grant as outbound
      //  so temporarily pausing communication cannot bypass Gate 6.)
      if (recSess.communicationEnabled && g.id && ctx?.isGrantLive && !ctx.isGrantLive(g.id)) continue;
      if (this.isExternalReaderSession(recSess)) return true;
      if (!this.member(roomId, recSid)) return true;
    }
    return false;
  }

  /** Owner-controlled room trust topology setter (fails closed if external readers or outbound shares exist). */
  setRoomTrustTopology(roomId: string, trustTopology: RoomTrustTopology) {
    const conv = this.bus.conversations.get(roomId);
    requireThat(conv && conv.kind === "room", "room_not_found", 404);
    if (trustTopology === "personal_team") {
      requireThat(!this.hasActiveExternalReader(roomId), "external_reader_present", 409);
      requireThat(!this.hasOutboundCrossRoomShare(roomId), "cross_room_share_present", 409);
    }
    const prev = conv.trustTopology ?? "shared_boundary";
    if (prev === trustTopology && conv.trustTopology === trustTopology) {
      return { roomId, trustTopology, policyEpoch: this.store.provenance.epoch, changed: false };
    }
    this.store.command(this.bus, (tx) => {
      if (prev === "personal_team" && trustTopology === "shared_boundary") {
        this.downgradePersonalTeam(tx, roomId, "owner_downgrade");
      } else {
        remember(tx, conv);
        conv.trustTopology = trustTopology;
        this.roomGrants.recordTrustTopology(tx, roomId, trustTopology);
        this.bus.moduleChanged("room_trust", roomId, roomId);
        tx.afterCommit(() => {
          this.clearSupplyCache();
          this.retrievalCache?.syncEpoch(this.store.provenance.epoch, () => {
            this.service<SemanticChannels>("semantic")?.clearCache?.();
          });
        });
      }
    });
    return { roomId, trustTopology: this.roomTrustTopology(roomId), policyEpoch: this.store.provenance.epoch, changed: true };
  }

  /** Gate 6 Atomic Downgrade Fence (room privacy boundary): inside ONE SQLite tx, downgrade `personal_team` -> `shared_boundary`,
   * increment `policy_epoch` via `room_access`, invalidate ContextCompiler & RetrievalIndex, purge in-flight room
   * deliveries, and write a `CaptureWatermark` downgrade fence preventing retroactive private capture. */
  downgradePersonalTeam(tx: UnitOfWork, roomId: string, reason: string) {
    tx.check();
    const conv = this.bus.conversations.get(roomId);
    if (!conv || conv.kind !== "room") return;
    if (conv.trustTopology === "personal_team") {
      remember(tx, conv);
      conv.trustTopology = "shared_boundary";
    }
    this.roomGrants.recordTrustTopology(tx, roomId, "shared_boundary", reason);
    this.bus.invalidateRoomInFlightDeliveries(tx, roomId);
    this.service("memory")?.autoCapture.writeDowngradeFence(tx, roomId, reason);
    this.bus.moduleChanged("room_trust", roomId, roomId);
    this.clearSupplyCache();
    tx.rollback(() => this.clearSupplyCache());
    tx.afterCommit(() => {
      this.clearSupplyCache();
      this.retrievalCache?.syncEpoch(this.store.provenance.epoch, () => {
        this.service<SemanticChannels>("semantic")?.clearCache?.();
      });
    });
  }
  recordSupply(
    scope: SupplyScope,
    items: Supply[],
    via: string,
    { tx, check }: { tx?: UnitOfWork; check?: AppliedCheck } = {},
  ) {
    const rows = items.map((i) => ({
      check: scope.attemptId ? check : undefined,
      actor: scope.actor,
      epoch: this.bus.sessions.get(scope.actor)?.bindingEpoch ?? 1,
      version: i.version,
      authority: i[authority],
      original: i[requiredOriginal],
      flaggedRefs: i[flaggedRefs],
      via,
      workId: scope.workId,
      attemptId: scope.attemptId,
      scope: scope.roomId ?? scope.projectId,
    }));
    if (tx) this.store.provenance.append(tx, rows);
    else this.store.provenance.record(rows);
  }

  // Supply and coverage remain auditable after retirement. Only use the
  // registry to recognize an older excerpt with no frozen requirement.
  originalCoverage(
    actor: string,
    epoch: number,
    attempt: string,
    versions: readonly string[],
    rows = this.store.provenance.originals(actor, epoch, attempt),
  ) {
    const registry = this.service<{ version(id: string): { partialQuote?: true } | undefined }>("learning");
    const required = new Map<string, RequiredOriginal | null>();
    for (const row of rows) {
      const prev = required.get(row.version);
      if (prev === undefined) required.set(row.version, row.original);
      else if (prev && (prev.ref !== row.original.ref || prev.hash !== row.original.hash || prev.total !== row.original.total)) {
        required.set(row.version, null);
      }
    }
    const results: { version: string; coverage: "unknown" | "none" | "partial" | "complete" }[] = [];
    for (const version of versions) {
      if (!required.has(version) && !registry?.version(version)?.partialQuote) continue;
      const original = required.get(version);
      const coverage = original
        ? this.store.reads.coverage(attempt, actor, epoch, original.ref, original.hash, original.total)
        : "unknown";
      results.push({ version, coverage });
    }
    return results;
  }

  requireSupply(actor: string, epoch: number, attempt: string, used: string[] = [], output: () => string) {
    const rows = this.store.provenance.originals(actor, epoch, attempt);
    if (used.length) {
      const offered = this.store.provenance.mounted(actor, epoch, attempt);
      requireThat(
        used.every((id) => offered.includes(id)),
        "resource_not_supplied",
        422,
      );
      const missing = this.originalCoverage(actor, epoch, attempt, used, rows).find((row) => row.coverage !== "complete");
      if (missing) {
        const refRow = rows.find((r) => r.version === missing.version);
        const isSkill = Boolean(refRow?.original.ref.startsWith("skill:"));
        throw new Rejected(
          422,
          isSkill
            ? "incomplete_original: " +
                missing.version +
                `. Read the full Skill with keelbay_read({ ref: "${refRow!.original.ref}" }) (or keelbay_individual_assets with this workId, attemptId, version and an empty query) from the first page through every nextOffset before resubmitting.`
            : "incomplete_original: " +
                missing.version +
                ". Get its refs with keelbay_memory_search using this workId, attemptId, version and an empty query. " +
                "Use keelbay_read from the first page through every nextOffset. Check exceptions before resubmitting.",
        );
      }
    }
    // Catch accidental copy/paste of this attempt's private grant-bearing access references,
    // including ordinary history references to the very same grant. Public `skill:<versionId>` refs
    // carry no private grant token and are excluded from the private-source leak check.
    if (rows.length) {
      const body = output();
      for (const { original } of rows) {
        if (original.ref.startsWith("skill:")) continue;
        const grant = original.ref.split(".")[1];
        requireThat(
          !body.includes(original.handle) && !(grant && body.includes(grant)),
          "private_source_ref: cite the source in plain language and keep access references out of the result",
          422,
        );
      }
    }
  }

  constructor(
    readonly bus: MemoryBus,
    readonly store: SqliteSnapshotStore,
    readonly fetchHistory?: FetchHistory,
    readonly artifactBytes?: (artifact: Artifact) => Buffer,
  ) {
    this.directory = new ToolCatalog(bus, this.mounted, () => this.installing);
    this.roomGrants = new RoomGrants(bus, store, (name) => this.has(name));
    this.tool = this.directory.tool.bind(this.directory);
    this.readTools = this.directory.readTools.bind(this.directory);
    this.onCatalogChange = this.directory.onCatalogChange.bind(this.directory);
    this.catalogRevision = this.directory.catalogRevision.bind(this.directory);
    this.toolNames = this.directory.toolNames.bind(this.directory);
    this.toolContractDigest = this.directory.toolContractDigest.bind(this.directory);
    this.catalog = this.directory.catalog.bind(this.directory);
    this.member = this.roomGrants.member.bind(this.roomGrants);
    this.bind = this.roomGrants.bind.bind(this.roomGrants);
    this.current = this.roomGrants.current.bind(this.roomGrants);
    this.grant = this.roomGrants.grant.bind(this.roomGrants);
    this.canDelegate = this.roomGrants.canDelegate.bind(this.roomGrants);
    this.canAccept = this.roomGrants.canAccept.bind(this.roomGrants);
    this.codexAccess = this.roomGrants.codexAccess.bind(this.roomGrants);
    this.authorize = this.roomGrants.authorize.bind(this.roomGrants);
    this.roomRevision = this.roomGrants.roomRevision.bind(this.roomGrants);
    this.roomAccessView = this.roomGrants.roomAccessView.bind(this.roomGrants);
    this.applyAutoPreset = this.roomGrants.applyAutoPreset.bind(this.roomGrants);
    this.roomAutoDefault = this.roomGrants.roomAutoDefault.bind(this.roomGrants);
    this.activeRoomAutoPresetId = this.roomGrants.activeRoomAutoPresetId.bind(this.roomGrants);
    this.isRoomAutoPresetActive = this.roomGrants.isRoomAutoPresetActive.bind(this.roomGrants);
    this.bus.setExternalReaderSessionCheck((s) => this.isExternalReaderSession(s));
    this.bus.setRoomTrustDowngradeHook((tx, roomId, reason) => this.downgradePersonalTeam(tx, roomId, reason));
    this.bus.setRoomExitTrustHook((tx, roomId) => {
      if (this.hasOutboundCrossRoomShare(roomId)) {
        this.downgradePersonalTeam(tx, roomId, "departed_member_retained_grant");
      }
    });
  }

  mount(plugin: Plugin) {
    requireThat(!this.has(plugin.name), "duplicate_module");
    for (const dep of plugin.requires ?? []) requireThat(this.has(dep), "missing_service: " + dep);
    this.installing = plugin.name;
    this.mounted.set(plugin.name, { plugin });
    try {
      const dispose = plugin.install(this);
      if (dispose) this.mounted.get(plugin.name)!.dispose = dispose;
    } catch (error) {
      this.remove(plugin.name);
      throw error;
    } finally {
      this.installing = "";
    }
  }

  remove(name: string) {
    for (const entry of this.mounted.values()) {
      if (entry.plugin.requires?.includes(name)) this.remove(entry.plugin.name);
    }
    const entry = this.mounted.get(name);
    this.mounted.delete(name);
    this.directory.remove(name);
    this.supplements.delete(name);
    this.guards.delete(name);
    this.preflights.delete(name);
    this.jobs.delete(name);
    this.services.delete(name);
    entry?.dispose?.();
  }

  close() {
    this.clearSupplyCache();
    for (const name of [...this.mounted.keys()].reverse()) this.remove(name);
    this.retrievalCache?.close();
  }
  has(name: string) {
    return this.mounted.has(name);
  }
  provide<K extends keyof HostServiceMap>(service: HostServiceMap[K]): void;
  provide(service: unknown): void;
  provide(service: unknown) {
    this.services.set(this.installing, service);
  }
  provideNamed<K extends keyof HostServiceMap>(name: K, service: HostServiceMap[K]) {
    this.services.set(name, service);
    return () => {
      if (this.services.get(name) === service) this.services.delete(name);
    };
  }
  service<K extends keyof HostServiceMap>(name: K): HostServiceMap[K] | undefined;
  service<T>(name: string): T | undefined;
  service<T>(name: string) {
    return this.services.get(name) as T | undefined;
  }
  guard(
    check: (ref: string, delivery: Delivery, purpose: "send" | "history") => boolean,
    preflight?: (ref: string) => boolean,
  ) {
    this.guards.set(this.installing, check);
    if (preflight) this.preflights.set(this.installing, preflight);
  }
  preflight(message: Message) {
    const d = message.dispatch;
    return !d || (this.guards.has(d.module) && (this.preflights.get(d.module)?.(d.ref) ?? true));
  }
  recover(job: () => Promise<void>) {
    requireThat(this.installing, "module_registration_required");
    const jobs = this.jobs.get(this.installing) ?? [];
    jobs.push(job);
    this.jobs.set(this.installing, jobs);
  }
  private readonly tickErrors: { at: string; module: string; error: string }[] = [];
  recentTickErrors() {
    return [...this.tickErrors];
  }
  async tick() {
    for (const [name, jobs] of this.jobs) {
      for (const job of jobs) {
        if (this.jobs.get(name) !== jobs) break;
        try {
          await job();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err ?? "tick_error");
          this.tickErrors.push({ at: new Date().toISOString(), module: name, error: msg });
          if (this.tickErrors.length > 40) this.tickErrors.splice(0, this.tickErrors.length - 40);
          console.error(`[keelbay] module tick isolated error (${name}):`, msg);
        }
      }
    }
  }

  requireAccess(actor: Actor, module: string, permitted = true) {
    const session = this.bus.sessions.get(actor);
    const principal = actor === "user" || (!!session && !session.archivedAt && session.communicationEnabled);
    const decision = decide({ module: this.has(module), supported: true, authorized: principal && permitted });
    if (decision.kind === "deny") {
      if (decision.reason === "module_unavailable") throw new Rejected(409, decision.reason);
      throw new Rejected(403, "purpose_denied");
    }
  }

  /** Read authorization is shared by search, inbox, files, Work sources and reply references. */
  canReadMessage(actor: Actor, message: Message): boolean {
    if (actor === "user") return true;
    const session = this.bus.sessions.get(actor);
    if (!session || !session.communicationEnabled || session.archivedAt) return false;
    if (!this.canSupplyMessage(actor, message)) return false;
    if (message.conversationId === "dm_" + actor) return (message.directBindingEpoch ?? 1) === (session.bindingEpoch ?? 1);
    const member = historyMember(this, message.conversationId, actor);
    if (
      !member ||
      (member.historyScope === "since_join" &&
        (member.sinceSeq !== undefined ? message.seq < member.sinceSeq : message.createdAt < member.joinedAt))
    )
      return false;
    if (message.dispatch) {
      const addressed = this.bus.deliveriesForMessage(message.id).find((d) => d.recipientSessionId === actor);
      if (!addressed || addressed.state !== "submitted" || !this.admit(message, addressed, "history")) return false;
    }
    return true;
  }

  inherit(actor: Actor, parents: Iterable<string>, via: string, unit?: UnitOfWork) {
    this.store.provenance.inherit(actor, this.bus.sessions.get(actor)?.bindingEpoch ?? 1, parents, via, unit);
  }

  recordReads(actor: Actor, ranges: ReadRange[], tx?: UnitOfWork) {
    const epoch = actor === "user" ? 0 : (this.bus.sessions.get(actor)?.bindingEpoch ?? 1);
    if (!ranges.length) return;
    const record = (unit: UnitOfWork) => {
      this.store.reads.append(unit, actor, epoch, ranges);
      this.inherit(
        actor,
        ranges.flatMap((r) => r.parents ?? []),
        ranges[0]!.via,
        unit,
      );
    };
    if (tx) record(tx);
    else this.store.tx.run(record);
  }

  /** Return the basis for reading or forwarding this file, never a
   * caller-provided assertion. Undefined is denied. [] is unrestricted. */
  artifactAccess(actor: Actor, id: string, destination?: string): string[] | undefined {
    const artifact = this.bus.artifactFor(id, destination);
    if (!artifact) return;
    if (actor === "user") return [];
    const session = this.bus.sessions.get(actor);
    if (!session?.communicationEnabled || session.archivedAt) return;
    if (artifact.sourceSessionId === actor && (artifact.sourceBindingEpoch ?? 1) === (session.bindingEpoch ?? 1)) return [];
    for (const message of this.bus.messagesWithArtifact(id)) {
      if ((!destination || destination === message.conversationId) && this.canReadMessage(actor, message))
        return this.messageOrigins(message);
    }
  }

  admit(message: Message, delivery: Delivery, purpose: "send" | "history" = "send") {
    const recipient = this.bus.sessions.get(delivery.recipientSessionId);
    if (
      !recipient ||
      !this.has("communication") ||
      !recipient.communicationEnabled ||
      recipient.archivedAt ||
      (recipient.bindingEpoch ?? 1) !== (delivery.bindingEpoch ?? 1)
    )
      return false;
    const member = this.member(message.conversationId, recipient.id);
    if (
      message.conversationId !== "dm_" + recipient.id &&
      (!member || (member.membershipEpoch ?? 1) !== (delivery.membershipEpoch ?? 1))
    )
      return false;
    const sender = this.bus.participants.get(message.senderId)?.sessionId;
    if (sender) {
      const source = this.bus.sessions.get(sender);
      if (
        !source?.communicationEnabled ||
        source.archivedAt ||
        (source.bindingEpoch ?? 1) !== (message.senderBindingEpoch ?? 1)
      )
        return false;
      const from = this.member(message.conversationId, sender);
      if (!from?.permissions.includes("write") || (from.membershipEpoch ?? 1) !== (message.senderMembershipEpoch ?? 1))
        return false;
    }
    if (!this.canSupplyMessage(recipient.id, message)) return false;
    const dispatch = message.dispatch;
    return !dispatch || this.guards.get(dispatch.module)?.(dispatch.ref, delivery, purpose) === true;
  }

  // Valid only within the synchronous part of one read. Never reuse
  // authorization or evaluation results across calls, writes or an await.
  private readFrame?: {
    checks: Map<object, boolean>;
    originals: Map<string, Message>;
    decisions: Map<string, ReturnType<SqliteSnapshotStore["acceptances"]["history"]>>;
    revokedAcceptances: Map<string, boolean>;
  };

  // Multiple releases can cite the same work. Reuse the immutable SQLite
  // facts in this synchronous read, never an audience or a validity verdict.
  acceptanceHistory(workId: string) {
    const cache = this.readFrame?.decisions;
    const known = cache?.get(workId);
    if (known) return known;
    const rows = this.store.acceptances.history(workId);
    cache?.set(workId, rows);
    return rows;
  }

  // Lightweight indexed SQLite fact reused strictly inside one synchronous read frame (`pg-perf-0306`).
  hasInvalidatedAcceptanceWithoutActive(workId: string, revision: number): boolean {
    const cache = this.readFrame?.revokedAcceptances;
    const key = `${workId}\0${revision}`;
    const known = cache?.get(key);
    if (known !== undefined) return known;
    const revoked = this.store.acceptances.hasInvalidatedWithoutActive(workId, revision);
    cache?.set(key, revoked);
    return revoked;
  }

  // Reuse only the source row. Each grant, reader, version and derived
  // resource must still pass its own policy checks, including expiry.
  sourceMessage(id: string) {
    const originals = this.readFrame?.originals;
    const known = originals?.get(id);
    if (known) return known;
    const row = this.bus.getMessage(id);
    if (row) originals?.set(id, row);
    return row;
  }

  checkOnce(key: object, check: () => boolean) {
    const frame = this.readFrame?.checks;
    if (!frame) return check();
    const known = frame.get(key);
    if (known !== undefined) return known;
    const result = check();
    frame.set(key, result);
    return result;
  }
  // A native invocation must still be the one addressed to this member.
  // Do not infer a room from recency, an alias or a single membership.
  turnSource(actor: Actor, origin: TurnOrigin) {
    const message = origin.messageId && this.sourceMessage(origin.messageId);
    const delivery =
      message &&
      this.bus.deliveriesForMessage(message.id).find((d) => d.recipientSessionId === actor && d.submissionId === origin.id);
    requireThat(
      message &&
        delivery &&
        delivery.messageRevision === message.revision &&
        this.canReadMessage(actor, message) &&
        this.admit(message, delivery, "history"),
      "turn_source_unavailable",
      403,
    );
    return message;
  }
  call(actor: Actor, name: string, body: unknown, recheck?: () => void, origin?: TurnOrigin, reader?: ReaderConnection) {
    const tool = this.directory.get(name);
    requireThat(tool && this.has(tool.owner), "module_unavailable");
    this.requireAccess(actor, tool.owner, actor === "user" || tool.visible(actor));
    const schema =
      tool.dispatched && origin?.messageId && this.sourceMessage(origin.messageId)?.dispatch?.module === tool.owner
        ? tool.dispatched
        : tool.schema;
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new Rejected(422, parsed.error.issues.map((e) => e.path.join(".") + " " + e.message).join(", "));
    recheck?.();
    // Passive owner read-only polling/queries never starve background lanes;
    // mutating user actions and active agent tool calls mark foreground activity.
    if (!tool.readonly || actor !== "user") this.foreground();
    const execute = () => tool.execute(actor, parsed.data, recheck, origin, reader);
    if (tool.readonly) return this.inspect(execute);
    // A nested write invalidates the caller's entire read frame.
    this.readFrame = undefined;
    return execute();
  }

  // Isolated validation inside a command can share a read frame only until
  // the synchronous validation returns, before any change is applied.
  withinRead<T>(read: () => T) {
    return this.readFrame ? read() : this.inspect(read);
  }

  inspect<T>(read: () => T) {
    const previous = this.readFrame;
    this.readFrame = { checks: new Map(), originals: new Map(), decisions: new Map(), revokedAcceptances: new Map() };
    try {
      return read();
    } finally {
      this.readFrame = previous;
    }
  }
}
