import { NativeSync, syncView } from "./native-sync.js";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { WorkService } from "./modules/work.js";
import { locateArtifact, readArtifact } from "./artifacts.js";
import { mkdirSync, realpathSync } from "node:fs";
import { mcpLauncher } from "@keelbay/mcp/local";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  FileInboxAdapter,
  NativeTurnAdapter,
  antigravityCli,
  antigravityDialect,
  claudeCli,
  claudeDialect,
  codexCli,
  codexDialect,
  discoverCliProcesses,
  processesToEndpoints,
  type McpLaunch,
  type TurnEnd,
  type TurnProgressAdapterEvent,
} from "@keelbay/adapters";
import type { ContextSnapshot, Delivery, DiscoveredEndpoint, Message, Readiness, Session, SessionAdapter } from "@keelbay/core";
import { MemoryBus } from "@keelbay/core";
import { SqliteSnapshotStore } from "@keelbay/core/node";
import { Bindings, type TurnScope, type TurnConsent } from "./identity.js";
import { TurnProgressHub } from "./turn-progress-hub.js";
import { assemble, INTELLIGENCE_MODULES } from "./modules/index.js";
import type { Host, Plugin } from "./modules/host.js";
import { localMlxPlugin, type LocalMlxOptions } from "./modules/semantic-mlx.js";
import { isIntelligenceDisabled } from "./bootstrap.js";

/** Resolved at call time so callers can pass explicit `home` or set KEELBAY_HOME before createRuntime. */
export function keelbayHome(explicitHome?: string) {
  if (explicitHome !== undefined && typeof explicitHome !== "string") {
    throw new TypeError(`keelbayHome expects an optional string path, received ${typeof explicitHome}`);
  }
  const explicit = explicitHome?.trim();
  if (explicit) return explicit;
  const fromEnv = process.env.KEELBAY_HOME?.trim();
  if (fromEnv) return fromEnv;
  if (process.env.KEELBAY_REQUIRE_EXPLICIT_HOME === "1") {
    throw new Error(
      "KEELBAY_REQUIRE_EXPLICIT_HOME=1 is active: refusing to fall back to default ~/.keelbay; pass { home } or set KEELBAY_HOME.",
    );
  }
  return join(homedir(), ".keelbay");
}

export type StreamTurnCheck = {
  sessionId: string;
  conversationId?: string;
  bindingEpoch: number;
  membershipEpoch?: number;
};

export type DaemonRuntime = {
  modules: Host;
  bindings: Bindings;
  bus: MemoryBus;
  turnProgress: TurnProgressHub;
  /** Single authoritative authorization check shared by TurnProgressHub and SSE Lane 2. */
  canStreamTurn: (turn: StreamTurnCheck) => boolean;
  inbox: FileInboxAdapter;
  native: NativeTurnAdapter[];
  store: SqliteSnapshotStore;
  persist: () => void;
  /** Time-driven work: uncertain read-back, reopened rate windows, adapter holds, native transcript sync. */
  tick: () => Promise<boolean>;
  /** Read new native transcript records of one session into the bus. */
  syncNative: (sessionId: string) => Promise<void>;
  /** Give the native session its Keelbay name through its own CLI, so its app shows the same title. */
  renameNative: (sessionId: string) => Promise<void>;
  /** Stop a running Keelbay turn on a native session. */
  interrupt: (sessionId: string) => boolean;
  /** Monotonic revision incremented only on Work/Worktree/Context/Room/Membership changes (not plain chat messages). */
  deliveryRevision: () => number;
  refreshDiscovery: () => Promise<DiscoveredEndpoint[]>;
  paths: { home: string; db: string; inbox: string; artifacts: string };
};

export type RuntimeOptions = {
  /** Explicit workspace home directory. Takes precedence over KEELBAY_HOME and ~/.keelbay. */
  home?: string;
  modules?: string[];
  plugins?: Plugin[];
  /** Hard assembly-time escape hatch: unmount learning/memory/individual/team/semantic/agents without mutating disk policy. */
  intelligenceDisabled?: boolean;
  /** Optional local MLX semantic retrieval configuration (remains idle unless policy.semantic === true). */
  semantic?: LocalMlxOptions | false;
  hydrate?: boolean;
  /** Only the long-lived daemon subscribes to transcript changes. */
  observeNative?: boolean;
  /** Daemon URL agents' MCP servers talk back to. */
  daemonUrl?: string;
  /** Test seam: the native adapters to use instead of the real Codex / Claude / Antigravity CLIs. */
  native?: (
    onTurnEnd: (end: TurnEnd) => void,
    mcp: McpLaunch,
    onTurnProgress?: (event: TurnProgressAdapterEvent) => void,
  ) => NativeTurnAdapter[];
};

const DEFAULT_GLOBAL_POLICY = `# KEELBAY.md

- Every session keeps its native identity. Use work tools for tracked assignments and messages for discussion.
- When you need someone else, @ them and say what you expect back.
- Cite sources and artifacts in replies; say so plainly when a result is uncertain.`;

function nativeAdapters(
  options: RuntimeOptions,
  onTurnEnd: (end: TurnEnd) => void,
  resolvedHome?: string,
  onTurnProgress?: (event: TurnProgressAdapterEvent) => void,
) {
  const mcp = {
    command: process.execPath,
    args: [mcpLauncher, "--home", resolvedHome ?? keelbayHome(options.home), "--daemon", options.daemonUrl ?? "http://127.0.0.1:8787"],
  };
  const created =
    options.native?.(onTurnEnd, mcp, onTurnProgress) ?? [
      new NativeTurnAdapter({ id: "codex-native", dialect: codexDialect(), cli: codexCli, mcp, onTurnEnd, onTurnProgress }),
      new NativeTurnAdapter({ id: "claude-native", dialect: claudeDialect(), cli: claudeCli, mcp, onTurnEnd, onTurnProgress }),
      new NativeTurnAdapter({
        id: "antigravity-native",
        dialect: antigravityDialect(),
        cli: antigravityCli,
        mcp,
        onTurnEnd,
        onTurnProgress,
      }),
    ];
  if (onTurnProgress) {
    for (const adapter of created) adapter.setProgressListener(onTurnProgress);
  }
  return created;
}

function discover(native: NativeTurnAdapter[]) {
  return async () => {
    const [processes, ...sessions] = await Promise.all([
      discoverCliProcesses().then(processesToEndpoints),
      ...native.map(a => a.discover()),
    ]);
    return [...sessions.flat(), ...processes];
  };
}

/** Discovery is read-only and may run while a daemon owns the data directory. */
export function discoverLocal() {
  return discover(nativeAdapters({}, () => {}))();
}

export function workspacePaths(explicitHome?: string): DaemonRuntime["paths"] {
  const home = realpathSync(keelbayHome(explicitHome));
  return {
    home,
    db: join(home, "keelbay.db"),
    inbox: join(home, "inbox"),
    artifacts: join(home, "artifacts"),
  };
}

export function createRuntime(options: RuntimeOptions = {}): DaemonRuntime {
  if (options !== undefined && (typeof options !== "object" || options === null || Array.isArray(options))) {
    throw new TypeError(
      `createRuntime expects an options object (e.g. createRuntime({ home })), received ${options === null ? "null" : Array.isArray(options) ? "array" : typeof options}`,
    );
  }
  if (options.home !== undefined && (typeof options.home !== "string" || !options.home.trim())) {
    throw new TypeError("createRuntime({ home }) expects a non-empty string path when home is provided");
  }
  const targetHome = keelbayHome(options.home);
  mkdirSync(targetHome, { recursive: true });
  const paths = workspacePaths(targetHome);
  const store = new SqliteSnapshotStore(paths.db);
  try {
    return initializeRuntime(options, paths, store);
  } catch (error) {
    store.close();
    throw error;
  }
}

function assignmentOf(message?: Message) {
  const dispatch = message?.dispatch;
  return dispatch?.module === "work" && !dispatch.ref.startsWith("receipt_") ? dispatch.ref : undefined;
}

// The dispatch snapshots pin the membership and authorization at launch.
// Check both against live state on every request, including catalog refresh.
function nativeScope(
  { bus, modules }: DaemonRuntime,
  session: Session,
  delivery: Delivery,
  inlineOnly: boolean,
  assignment?: string,
  consent?: TurnConsent,
): TurnScope | undefined {
  if (!inlineOnly && !assignment) return;
  const roomId = delivery.conversationId;
  const binding = {
    sessionId: session.id,
    epoch: session.bindingEpoch ?? 1,
    membershipEpoch: delivery.membershipEpoch ?? 1,
  };
  return {
    roomId,
    inlineOnly,
    omitInputs: assignment ? modules.service<WorkService>("work")?.assignmentOmissions(session.id, assignment) : undefined,
    current: () =>
      (!inlineOnly || bus.sessions.get(session.id)?.nativeResume?.revision === session.nativeResume?.revision) &&
      (roomId === "dm_" + session.id || modules.current(roomId, binding)),
    tools: () => {
      // Only conversation and coordinator turns can publish to a room.
      // An assignment has a private return path, even for a room lead.
      if (assignment) {
        // supply-check: Scoped single-step Worker turns use an explicit minimal whitelist
        // instead of dumping all 20+ readTools (cuts Worker MCP schema by ~70-75% to 6-9 KiB).
        const tools: string[] = [];
        if (modules.has("work")) {
          tools.push("keelbay_work_get", "keelbay_work_open");
          if (!inlineOnly) tools.push("keelbay_work_submit");
        }
        if (modules.has("context")) tools.push("keelbay_read", "keelbay_search");
        if (modules.has("communication")) {
          tools.push("keelbay_room");
          if (!inlineOnly) tools.push("keelbay_artifact_get", "keelbay_artifact_put");
        }
        if (modules.has("learning")) {
          // release-check: Dynamically mount recall/review tools only when enabled for this actor
          // (0 B overhead when learning is off; enables headless_resume on-demand recall when enabled).
          tools.push(
            ...modules.toolNames(session.id, [
              "keelbay_memory_search",
              "keelbay_individual_assets",
              "keelbay_individual_review",
            ]),
          );
        }
        if (inlineOnly && consent?.current()) tools.push(...consent.tools);
        return [...new Set(tools)];
      }
      const nonChatDiagnostics = new Set(["keelbay_audit_projection", "keelbay_trace_resolve", "keelbay_work_episodes"]);
      const consentTools = inlineOnly && consent?.current() ? consent.tools : [];
      // release-check: On inlineOnly (nativeResume.enabled) turns, keep read-only discovery/preview tools
      // strictly symmetric with execution permissions so unreachable team preview tools are never mounted
      // and authorized one-time handoffs can be claimed cleanly via `keelbay_handoff_update`.
      const canTeamStart = !inlineOnly || consentTools.includes("keelbay_team_start");
      const tools = modules.readTools(session.id).filter((name) => {
        if (nonChatDiagnostics.has(name)) return false;
        if (!canTeamStart && (name === "keelbay_team_policies" || name === "keelbay_team_preview")) return false;
        return true;
      });
      if (tools.includes("keelbay_handoffs") && modules.has("context")) {
        tools.push("keelbay_handoff_update");
      }
      if (modules.has("communication")) {
        tools.push("keelbay_room", "keelbay_send");
        if (!inlineOnly) tools.push("keelbay_artifact_get", "keelbay_artifact_put");
      }
      // Visibility on a full host does not preapprove the tool. The host
      // may still prompt, and submission rechecks the exact assignment.
      if (!inlineOnly && modules.has("work")) tools.push("keelbay_work_submit");
      else if (consentTools.length) tools.push(...consentTools);
      return [...new Set(tools)];
    },
  };
}

function initializeRuntime(options: RuntimeOptions, paths: DaemonRuntime["paths"], store: SqliteSnapshotStore): DaemonRuntime {
  const { home } = paths;
  for (const dir of [paths.inbox, paths.artifacts]) mkdirSync(dir, { recursive: true });

  let runtime: DaemonRuntime;
  let turnProgress!: TurnProgressHub;
  const native = nativeAdapters(options, end => {
    if (store.isClosed) return;
    turnProgress.finish(end.sessionId, {
      turnRunId: end.turnRunId,
      reason: end.stop === "cancelled" ? "interrupted" : end.ok ? "completed" : "failed",
    });
    // The durable assignment remains identifiable even when consent or
    // credentials disappeared while an interrupted host was shutting down.
    const assignment = end.messageId && assignmentOf(runtime.bus.getMessage(end.messageId));
    runtime.bindings.endTurn(end.turnRunId);
    if (assignment && end.turnRunId) {
      try {
        runtime.modules.service<WorkService>("work")?.turnEnded(assignment, end.turnRunId, end.stop ?? (end.ok ? "no_result" : "failed"));
      } catch (error) {
        console.error("[keelbay] could not checkpoint ended turn", error);
      }
    }
    void finishTurn(runtime, end);
  }, home, (event) => {
    if (store.isClosed) return;
    if (event.delta.kind === "uncertain_delivery") {
      turnProgress.revoke(event.sessionId, {
        turnRunId: event.turnRunId,
        attemptId: event.attemptId,
        bindingEpoch: event.bindingEpoch,
        conversationId: event.conversationId,
        reason: "uncertain_delivery",
      });
      return;
    }
    turnProgress.ingest(event);
  });
  const inbox = new FileInboxAdapter(paths.inbox);
  const adapters = new Map<string, SessionAdapter>([[inbox.id, inbox], ...native.map((a) => [a.id, a] as const)]);
  const adapterFor = (session: Session): SessionAdapter => adapters.get(session.adapterId ?? inbox.id) ?? inbox;

  const fresh = new MemoryBus({
    admit: (message, delivery) => runtime.modules.admit(message, delivery),
    writer: store,
    workdir: (session) => {
      const adapter = adapterFor(session);
      return adapter instanceof NativeTurnAdapter ? adapter.workdirSlot(session) : undefined;
    },
    channel: (session, requested) => {
      const adapter = adapters.get(session.adapterId ?? inbox.id);
      const channels = adapter instanceof NativeTurnAdapter ? adapter.channelsFor(session) : adapter?.capabilities.channels;
      return requested ? channels?.find(c => c === requested) : channels?.[0];
    },
    inject: async ({ session, message, delivery, compiledQuery, allowed }) => {
      const adapter = adapterFor(session);
      if(!runtime.modules.preflight(message))
        return {ok:false as const,rejectedBeforeStart:true,hold:"missing_input",error:"Original input is unavailable or failed verification"};
      const turn = delivery.channel === "headless_resume" ? delivery.submissionId : undefined;
      let approvedTools: (() => readonly string[]) | undefined;
      if (turn) {
        const assignment = assignmentOf(message);
        const consent = runtime.modules.service<WorkService>("work")?.nativeConsent(session, message, assignment);
        const inlineOnly = adapter instanceof NativeTurnAdapter && adapter.canOfferResume(session) && !!session.nativeResume?.enabled;
        const scope = nativeScope(runtime, session, delivery, inlineOnly, assignment, consent);
        runtime.bindings.startTurn(session, turn, assignment, consent, runtime.modules.agentPin(session.id), scope);
        if (scope?.inlineOnly) approvedTools = () => runtime.bindings.connectedTools(turn);
        else if (consent) approvedTools = () => consent.current() ? consent.tools : [];
      }
      const result = await adapter.inject!(session, message, compiledQuery, delivery, allowed, approvedTools)
        .finally(() => {
          if (turn && !store.isClosed && (!(adapter instanceof NativeTurnAdapter) || !adapter.activeTurn(session,turn)))
            runtime.bindings.endTurn(turn);
        });
      if (!result.ok) {
        if (turn && !store.isClosed) {
          if (result.uncertain) {
            turnProgress.revoke(session.id, {
              turnRunId: turn,
              attemptId: delivery.id,
              bindingEpoch: session.bindingEpoch ?? 1,
              conversationId: delivery.conversationId,
              reason: "uncertain_delivery",
            });
          } else {
            turnProgress.finish(session.id, { turnRunId: turn, reason: "failed" });
          }
        }
        return result;
      }
      return {
        ok: true as const,
        nativeMessageId: result.nativeMessageId,
        adapterId: adapter.id,
        proof: result.proof,
        running: result.running === true,
      };
    },
    verify: async ({ session, message, delivery, frozenQuery }) =>
      adapters.get(session.adapterId ?? inbox.id)?.verify?.(session, message, delivery.compiledContextHash ?? "", frozenQuery, delivery) ?? { status: "unknown" as const },
    readiness: async (session, channel): Promise<Readiness> => (await adapterFor(session).readiness?.(session, channel)) ?? { ready: true },
  });
  const bus = options.hydrate ? store.load(fresh, file => locateArtifact(paths.artifacts, file)) : fresh;
  if (options.hydrate) inbox.discardInterruptedStages(bus.deliveries);
  const canStreamTurn = (turn: StreamTurnCheck): boolean => {
    if (store.isClosed) return false;
    const s = bus.sessions.get(turn.sessionId);
    if (!s || s.archivedAt || !s.communicationEnabled) return false;
    if ((s.bindingEpoch ?? 1) !== turn.bindingEpoch) return false;
    const adapter = adapters.get(s.adapterId ?? inbox.id);
    if (adapter instanceof NativeTurnAdapter && adapter.canOfferResume(s) && !s.nativeResume?.enabled) return false;
    if (turn.conversationId) {
      const conv = bus.conversations.get(turn.conversationId);
      if (!conv) return false;
      const participant = [...bus.participants.values()].find((p) => p.sessionId === turn.sessionId);
      if (!participant) return false;
      const member = bus.memberships.find(
        (m) => m.conversationId === turn.conversationId && m.participantId === participant.id && !m.leftAt,
      );
      if (!member) return false;
      if (conv.kind === "room" && !member.permissions.includes("read")) return false;
      if (turn.membershipEpoch !== undefined && (member.membershipEpoch ?? 1) !== turn.membershipEpoch) {
        return false;
      }
    }
    return true;
  };
  let deliveryRev = 1;
  turnProgress = new TurnProgressHub({
    isTurnAllowed: canStreamTurn,
  });
  bus.onEvent((event) => {
    if (
      (event.eventType === "ModuleChanged" &&
        (event.payload.module === "work" ||
          event.payload.module === "worktree" ||
          event.payload.module === "context" ||
          event.payload.module === "room_trust")) ||
      event.eventType === "MembershipChanged" ||
      event.eventType === "RoomPolicyChanged" ||
      event.eventType === "RoomPaused" ||
      event.eventType === "RoomCreated"
    ) {
      deliveryRev += 1;
    }
    if (event.eventType === "SessionUpdated") {
      if (event.payload.nativeResume === false || event.payload.archived === true) {
        turnProgress.revoke(event.entityId, { reason: "revoked" });
      }
    } else if (event.eventType === "SessionBindingChanged") {
      const nextEpoch = typeof event.payload.epoch === "number" ? event.payload.epoch : undefined;
      turnProgress.revoke(event.entityId, { reason: "revoked", minBindingEpoch: nextEpoch });
    } else if (event.eventType === "SessionCommunicationChanged" && event.payload.enabled === false) {
      turnProgress.revoke(event.entityId, { reason: "revoked" });
    } else if (
      event.eventType === "DeliveryUncertain" &&
      typeof event.payload.recipientSessionId === "string" &&
      typeof event.payload.submissionId === "string" &&
      event.payload.submissionId.length > 0
    ) {
      turnProgress.revoke(event.payload.recipientSessionId, {
        turnRunId: event.payload.submissionId,
        conversationId: event.conversationId,
        reason: "uncertain_delivery",
      });
    } else if (
      event.eventType === "DeliveryCancelled" &&
      typeof event.payload.recipientSessionId === "string" &&
      typeof event.payload.submissionId === "string" &&
      event.payload.submissionId.length > 0
    ) {
      turnProgress.revoke(event.payload.recipientSessionId, {
        turnRunId: event.payload.submissionId,
        conversationId: event.conversationId,
        reason: "interrupted",
      });
    } else if (event.eventType === "MembershipChanged" && event.payload.action === "left" && event.conversationId) {
      const participant = bus.participants.get(event.entityId);
      if (participant?.sessionId) {
        const sid = participant.sessionId;
        const convId = event.conversationId;
        // O(1) active-only revocation (never scan historical bus.deliveries):
        // 1) Revoke any truly in-flight native adapter child turn even before first stdout arrives.
        for (const a of native) {
          const activeId = a.activeTurnRunId(sid, convId);
          if (activeId) turnProgress.revoke(sid, { turnRunId: activeId, conversationId: convId, reason: "revoked" });
        }
        // 2) Revoke any active turns already tracked in TurnProgressHub for (sid, convId).
        turnProgress.revoke(sid, { conversationId: convId, reason: "revoked" });
      }
    }
  });
  const bindings = new Bindings(bus, home, options.daemonUrl ?? "http://127.0.0.1:8787");
  const persist = () => { store.save(bus); bindings.refresh(); };
  const intelligenceDisabled = options.intelligenceDisabled ?? isIntelligenceDisabled([], process.env);
  const extraPlugins = [...(options.plugins ?? [])].filter(
    (p) => !intelligenceDisabled || !INTELLIGENCE_MODULES.has(p.name),
  );
  const configuredModules =
    options.modules ??
    process.env.KEELBAY_MODULES?.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  const learningActive = !intelligenceDisabled && (!configuredModules || configuredModules.includes("learning"));
  if (
    learningActive &&
    options.semantic !== false &&
    !extraPlugins.some((p) => p.name === "semantic") &&
    (options.semantic || process.env.KEELBAY_SEMANTIC_PYTHON)
  ) {
    extraPlugins.push(localMlxPlugin(options.semantic || undefined));
  }
  const modules = assemble(bus, store, options.modules, extraPlugins, async (session, checkpoint) => {
    const adapter=adapters.get(session.adapterId ?? inbox.id);
    if(!adapter?.readHistory) throw new Error("history_not_supported");
    return adapter.readHistory(session,checkpoint);
  },artifact=>readArtifact(runtime,artifact), intelligenceDisabled);
  modules.setExternalReaderCheck((sessionId) => bindings.hasExternalReader(sessionId));

  store.beforeClose(() => {
    turnProgress.close();
    bindings.close();
    for (const s of bus.sessions.values()) if (s.nativeResume?.enabled) runtime.interrupt(s.id);
  });
  bindings.start();
  const nativeSessions = () =>
    [...bus.sessions.values()].filter((s) => !s.archivedAt && adapterFor(s) instanceof NativeTurnAdapter);

  const records = new NativeSync(bus, adapterFor);
  const syncNative = (id: string) => records.sync(id);
  store.beforeClose(() => records.close());

  const tick = async () => {
    await modules.tick();
    if (store.isClosed) return false;
    let changed = await bus.tick();
    if (store.isClosed) return false;
    for (const session of nativeSessions()) {
      const before = bus.nativeCheckpoints.get(session.id);
      await syncNative(session.id);
      if (store.isClosed) return false;
      if (bus.nativeCheckpoints.get(session.id) !== before) changed = true;
      // Queue submits used to mark the session running forever (no Keelbay child to end). Heal that.
      const adapter = adapterFor(session);
      if (
        bus.runtime.get(session.id)?.execution === "running" &&
        adapter instanceof NativeTurnAdapter &&
        !adapter.isRunning(session.id)
      ) {
        await bus.reportExecution(session.id, "idle");
        if (store.isClosed) return false;
        changed = true;
      }
    }
    return changed;
  };

  const renameNative = async (sessionId: string) => {
    const session = bus.sessions.get(sessionId);
    const adapter = session && adapterFor(session);
    if (!session || !adapter?.rename || session.nativeTitle === session.displayName) return;
    await adapter.rename(session, session.displayName);
    bus.markNativeTitle(session.id, session.displayName);
  };

  const refreshDiscovery = discover(native);

  const interrupt = (sessionId: string) => {
    turnProgress.revoke(sessionId, { reason: "interrupted" });
    if (!native.some(a => a.interrupt(sessionId))) return false;
    bindings.revokeTurns(sessionId);
    return true;
  };

  runtime = { bus, turnProgress, canStreamTurn, deliveryRevision: () => deliveryRev, inbox, native, store, persist, tick, syncNative, renameNative, interrupt, refreshDiscovery, paths, modules, bindings };

  // A turn that was running when the daemon stopped is not ours anymore — clear every session, not
  // only native ones (the demo seed used to leave a file-inbox session "Working" forever). No detail:
  // that string used to linger on the office floor as a host note.
  for (const [id, state] of bus.runtime) {
    if (state.execution === "running" || state.detail?.startsWith("Keelbay restarted")) bus.setSessionExecution(id, "idle");
  }
  // Pre-hold-era Failed rows for Codex writer conflicts become cancelled(attached), not a graveyard.
  if (bus.healWriterBusyFailures() > 0) persist();
  if (options.observeNative) records.start();
  return runtime;
}

// An inherited descriptor can outlive the launcher. Only probe the kernel
// for a short grace period after our own exit. The normal tick covers longer waits.
const WORKDIR_RELEASE_DELAYS = [50, 150, 300, ...Array<number>(8).fill(500)];

/** A native turn ended: read what it wrote, then free the session so its inbox continues in order. */
async function finishTurn(runtime: DaemonRuntime, end: TurnEnd) {
  try {
    if (runtime.store.isClosed) return;
    await runtime.syncNative(end.sessionId);
    if (runtime.store.isClosed) return;
    const detail = end.stop === "approval_required"
      ? "Codex needs approval. Check the native session and what ran before continuing."
      : `Native turn failed: ${end.error}`;
    await runtime.bus.reportExecution(end.sessionId, "idle", end.ok ? undefined : detail);
    if (runtime.store.isClosed) return;
    runtime.persist();
    const session = runtime.bus.sessions.get(end.sessionId);
    const slot = session && runtime.native.find(a => a.id === session.adapterId)?.workdirSlot(session);
    if (!slot || !runtime.bus.hasWorkdirWaiters(slot.key)) return;
    for (const ms of WORKDIR_RELEASE_DELAYS) {
      if (runtime.native.some(a => a.occupiesWorkdir(slot.key))) break;
      await sleep(ms, undefined, { ref: false });
      if (runtime.store.isClosed || runtime.native.some(a => a.occupiesWorkdir(slot.key))) break;
      if (!slot.busy()) {
        if (await runtime.bus.resumeWorkdir(slot.key) && !runtime.store.isClosed) runtime.persist();
        break;
      }
    }
  } catch (error) {
    console.error("[keelbay] finishing a native turn failed:", error);
  }
}

// Bind the studio to the exact sessions we seed. A native ID or an alias is
// user-controlled and must not confer studio permissions or trigger retirement.
const studioCast = [
  { alias: "lead", nativeIdentity: "demo-codex-lead", provider: "codex", host: "terminal", displayName: "Coordinator" },
  { alias: "builder", nativeIdentity: "demo-claude-builder", provider: "claude", host: "vscode_cli", displayName: "Adapter builder" },
  { alias: "reviewer", nativeIdentity: "demo-claude-reviewer", provider: "claude", host: "terminal", displayName: "Code reviewer" },
] as const;

export function isStudioDemoSession(session?: Session): boolean {
  return !!session && !session.adapterId && !session.workdir && studioCast.some((entry) =>
    session.id === "s_" + entry.alias && session.nativeIdentity === entry.nativeIdentity && session.provider === entry.provider
  );
}

/**
 * Seed the demo room: three demo identities over the file inbox, clearly not real sessions.
 * Opt-in only — production `serve` stays real-sessions-only.
 */
export async function seedDemoRoom(runtime: DaemonRuntime) {
  const { bus } = runtime;
  for(const entry of studioCast) {
    const seeded = bus.sessions.get("s_" + entry.alias);
    if ((seeded && !isStudioDemoSession(seeded)) || [...bus.sessions.values()].some(s =>
      s !== seeded && s.nativeIdentity === entry.nativeIdentity && s.provider === entry.provider
    )) throw new Error("Studio identities unavailable. Existing sessions remain unchanged.");
  }
  if (!bus.getPolicyDocument("global", "KEELBAY")) {
    bus.publishPolicy({ scope: "global", id: "KEELBAY", markdown: DEFAULT_GLOBAL_POLICY, updatedBy: "system" });
  }
  // Re-activate if a previous serve archived them.
  for (const session of bus.sessions.values()) {
    if (!isStudioDemoSession(session) || !session.archivedAt) continue;
    bus.updateSession({ sessionId: session.id, archived: false });
  }
  if (bus.conversations.has("room_dev")) {
    for (const { alias } of studioCast) {
      const pid = `p_${alias}`;
      if (!bus.participants.has(pid)) continue;
      const active = bus.memberships.some((m) => m.conversationId === "room_dev" && m.participantId === pid && !m.leftAt);
      if (!active) await bus.joinRoom({ conversationId: "room_dev", participantId: pid });
    }
    // A prior serve may have retired the cast (members left → wake fell to swarm). Restore the
    // studio topology so “Watch a demo” still shows coordinator dispatch.
    if (bus.conversations.get("room_dev")?.title !== "Keelbay Studio") {
      bus.renameRoom({ conversationId: "room_dev", title: "Keelbay Studio", actorId: "system" });
    }
    await bus.setWakeMode({
      conversationId: "room_dev",
      mode: "coordinator",
      coordinatorParticipantId: "p_lead",
      actorId: "system",
    });
    return;
  }

  for (const entry of studioCast) {
    bus.registerSession({
      session: { ...entry, id: "s_" + entry.alias, harness: "cli", communicationEnabled: true },
      participantId: "p_" + entry.alias,
    });
  }

  bus.createRoom({
    id: "room_dev",
    title: "Keelbay Studio",
    createdBy: "user",
    wakeMode: "coordinator",
    coordinatorParticipantId: "p_lead",
  });
  for (const { alias } of studioCast) await bus.joinRoom({ conversationId: "room_dev", participantId: `p_${alias}` });
}

/** Archive seeded studio identities so the UI defaults to real Codex/Claude sessions. */
export async function retireStudioDemo(runtime: DaemonRuntime) {
  let n = 0;
  for (const session of [...runtime.bus.sessions.values()]) {
    if (!isStudioDemoSession(session)) continue;
    const participant = [...runtime.bus.participants.values()].find((p) => p.sessionId === session.id);
    if (participant) {
      const active = runtime.bus.memberships.filter(
        (m) => m.participantId === participant.id && !m.leftAt,
      );
      for (const membership of active) {
        await runtime.bus.leaveRoom({
          conversationId: membership.conversationId,
          participantId: participant.id,
        });
      }
    }
    if (!session.archivedAt) {
      runtime.bus.updateSession({ sessionId: session.id, archived: true });
      n += 1;
    }
  }
  return n;
}

/** Messages per conversation the UI starts with; older ones are paged in on demand. */
const UI_HISTORY_WINDOW = 50;

/** Context metadata without the compiled text; the full snapshot is fetched per delivery when opened. */
type ContextMeta = Omit<ContextSnapshot, "query">;

/** Messages plus their deliveries, receipts and context metadata — what the UI needs to show them. */
function withDeliveries(bus: MemoryBus, messages: Message[]) {
  const deliveries = new Map<string, Delivery>();
  for (const message of messages) for (const d of bus.deliveriesForMessage(message.id)) deliveries.set(d.id, d);
  const contexts: Record<string, ContextMeta> = {};
  for (const id of deliveries.keys()) {
    const snapshot = bus.contextSnapshots.get(id);
    if (snapshot) {
      const { query: _query, ...meta } = snapshot;
      contexts[id] = meta;
    }
  }
  return {
    messages: messages.map(m => bus.incompleteNativeReply(m) ? { ...m, sourceClipped: true } : m),
    deliveries: [...deliveries.values()].map((d) => (bus.canQueueInIde(d) ? { ...d, canQueueInIde: true } : d)),
    receipts: [...deliveries.keys()].flatMap((id) => bus.receiptsForDelivery(id)),
    contexts,
  };
}

/** One page of a conversation's older history. */
export function historyPage(bus: MemoryBus, conversationId: string, beforeSeq: number, limit: number) {
  const page = bus.messagePage(conversationId, limit, beforeSeq);
  return { ...withDeliveries(bus, page.messages), hasMore: page.hasMore };
}

// The token identifies a running workspace. It carries no authority.
const instances = new WeakMap<MemoryBus, string>();
export type SnapshotRequest = {
  artifactRevision?: number;
  inspectMessage?: string;
  watch?: { workId: string; id: string }[];
  cursor: { instance: string; revision: number; event: number };
  windows: { id: string; fromSeq: number; expanded?: boolean }[];
  earlier?: string;
};

type WindowRange = { hasMore: boolean; fromSeq?: number; throughSeq?: number; expanded?: boolean };

/** Page requests never control a database limit. A client reading far back
 * receives at most one additional page and any changes to its pinned range.
 * An expired cursor starts again at the latest window. */
export function snapshotForUi(bus: MemoryBus, window = UI_HISTORY_WINDOW, request?: SnapshotRequest) {
  let instance = instances.get(bus);
  if (!instance) {
    instance = randomUUID();
    instances.set(bus, instance);
  }
  const lastEventSeq = bus.events.at(-1)?.seq ?? 0;
  const cursor = { instance, revision: bus.historyChanges.current, event: lastEventSeq };
  const changes =
    request?.cursor.instance === instance && request.cursor.event <= lastEventSeq
      ? bus.historyChanges.since(request.cursor.revision)
      : undefined;
  const base = changes ? request : undefined;
  const windows = new Map(base?.windows.map((w) => [w.id, w]));
  const conversations = [...bus.conversations.values()];
  const messages = new Map<string, Message>();
  const history: Record<string, WindowRange> = Object.create(null);
  for (const { id } of conversations) {
    const prior = windows.get(id);
    // The bus owns the high-water mark. Don't open unchanged bodies just
    // to rediscover the bounds on each event or periodic refresh.
    const last = bus.lastMessageSeq(id);
    const first = Math.max(1, last - window + 1);
    if (!prior || !last || prior.fromSeq > first) {
      const page = bus.messagePage(id, window);
      history[id] = {
        hasMore: page.hasMore,
        fromSeq: page.messages[0]?.seq,
        throughSeq: page.messages.at(-1)?.seq,
      };
      for (const m of page.messages) messages.set(m.id, m);
      continue;
    }
    const earlier = base?.earlier === id;
    if (earlier || prior.expanded) {
      const page = earlier ? bus.messagePage(id, window, prior.fromSeq) : undefined;
      const fromSeq = page?.messages[0]?.seq ?? prior.fromSeq;
      history[id] = { hasMore: fromSeq > 1, fromSeq, throughSeq: last, expanded: true };
      if (page) for (const m of page.messages) messages.set(m.id, m);
    } else {
      history[id] = { hasMore: first > 1, fromSeq: first, throughSeq: last };
    }
  }
  if (changes)
    for (const id of changes) {
      const m = bus.getMessage(id);
      if (!m) continue; // conservative invalidation after rollback
      const range = history[m.conversationId];
      if (range?.fromSeq && m.seq >= range.fromSeq) messages.set(id, m);
    }
  // Pending messages outside the visible interval are supplied afresh.
  // Once terminal they automatically disappear unless the reader paged back.
  // Active-only scan (`contract-check`): never iterate 38,000+ historical terminal deliveries per snapshot.
  for (const d of bus.activeDeliveries()) {
    if (messages.has(d.messageId)) continue;
    const message = bus.getMessage(d.messageId);
    const first = history[d.conversationId]?.fromSeq;
    if (message && (!base || !first || message.seq < first || (d.state === "held" && d.reason === "attached")))
      messages.set(message.id, message);
  }
  // A receipt or transcript can outlive the chat window. Return one
  // requested message with its own evidence, without changing that window.
  const inspect = request?.cursor.instance === instance ? request.inspectMessage : undefined;
  let inspection;
  if (inspect && !messages.has(inspect)) {
    const message = bus.getMessage(inspect);
    const first = message && history[message.conversationId]?.fromSeq;
    if (!message || !first || message.seq < first)
      inspection = { id: inspect, ...withDeliveries(bus, message ? [message] : []) };
  }
  const ordered = [...messages.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.seq - b.seq);
  const events = bus.events.slice(-400);
  return {
    cursor,
    ...(base ? { base: base.cursor, eventFloor: events[0]?.seq ?? 0 } : {}),
    workspaceId: bus.workspaceId,
    conversations: conversations.map((c) => ({
      ...c,
      policy: bus.policies.get(c.id),
      budgetUsage: bus.budgetUsage(c.id),
      submitted: bus.submittedCount(c.id),
      state: bus.roomState.get(c.id),
      document: c.policyDocumentId ? (bus.getPolicyDocument("room", c.policyDocumentId) ?? null) : null,
    })),
    globalDocument: bus.getPolicyDocument("global", "KEELBAY") ?? null,
    sessions: [...bus.sessions.values()].map((s) => ({ ...s, studioDemo: isStudioDemoSession(s) })),
    participants: [...bus.participants.values()],
    memberships: bus.memberships,
    ...withDeliveries(bus, ordered),
    ...(inspection ? { inspection } : {}),
    history,
    runtimes: Object.fromEntries(bus.runtime),
    ...bus.artifactSnapshot(base?.artifactRevision),
    nativeCheckpoints: Object.fromEntries(Array.from(bus.nativeCheckpoints, ([id, cp]) => [id, syncView(cp)])),
    events: base ? events.filter((e) => e.seq > base.cursor.event) : events,
    lastEventSeq,
  };
}
