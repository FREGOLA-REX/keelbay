import {
  FILE_INBOX_ID,
  fnv1a,
  PolicyChanged,
  policyDocumentBody,
  RecipientsChanged,
  roomMentions,
  TUNABLE_BUDGETS,
  usesFileInbox,
  workDisplayTitle,
  type Artifact,
  type Message,
  type RoomAutoSummary,
  type Session,
} from "@keelbay/core";
import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename } from "node:path";
import { z } from "zod";
import { materialize, readArtifact, readWorkspaceFile, storeArtifact } from "./artifacts.js";
import { HttpError, RawBody, type Body } from "./http.js";
import type { ReaderConnection } from "./identity.js";
import { asideAskSchema } from "./modules/aside.js";
import { auditProjectionSchema } from "./modules/audit-projection.js";
import { projectTrustPolicySchema } from "./modules/catalog-contract.js";
import { shareSchema, type Context } from "./modules/context.js";
import { handoffBriefSchema } from "./modules/handoff-brief.js";
import { requireThat, workAccessSchema } from "./modules/host.js";
import type { Registry } from "./modules/learning/registry.js";
import type { Work } from "./modules/model.js";
import { currentQuestion } from "./modules/work-clarification.js";
import { needsYouOf, type NeedsYouInput } from "./modules/needs-you.js";
import { roomAudiences } from "./modules/room-audience.js";
import { traceResolveSchema } from "./modules/trace-graph.js";
import type { WorkService } from "./modules/work.js";
import { resultWatch } from "./modules/work-results.js";
import {
  cleanupManagedSchema as worktreeCleanupSchema,
  ensureManagedSchema as worktreeEnsureManagedSchema,
  rebindSchema as worktreeRebindSchema,
  worktreeBindSchema,
  worktreeCreateSchema,
  worktreeRegisterSchema,
} from "./modules/worktree.js";
import { syncView } from "./native-sync.js";
import { historyPage, isStudioDemoSession, seedDemoRoom, snapshotForUi, type DaemonRuntime } from "./runtime.js";
import { waitForCatalog } from "./server-sse.js";

const INLINE_ARTIFACT_BYTES = 8 * 1024;

export type Handler = (ctx: {
  reader?: ReaderConnection;
  runtime: DaemonRuntime;
  params: string[];
  body: Body;
  url: URL;
  req: IncomingMessage;
  res: ServerResponse;
}) => Promise<unknown> | unknown;

export type RouteDef = { method: string; pattern: RegExp; mutates: boolean; handler: Handler };
export const routes: RouteDef[] = [];

function route(method: string, path: string, handler: Handler, mutates = method === "POST") {
  routes.push({ method, pattern: new RegExp(`^${path.replace(/:[a-zA-Z]+/g, "([^/]+)")}$`), mutates, handler });
}

export const readerTools = new Set(["keelbay_search", "keelbay_read", "keelbay_handoffs", "keelbay_handoff_update"]);
export function readerCatalogRevision(runtime: DaemonRuntime, actor?: string) {
  const catalog = runtime.modules.catalog("reader", undefined, "reader");
  const modules = catalog.modules.filter((m) => m === "context");
  const tools = catalog.tools.filter((t) => readerTools.has(t.name)).map((t) => t.name);
  const paired = Boolean(actor && runtime.bindings.hasExternalReader(actor));
  const roomTrust: [string, string][] = [];
  if (actor) {
    const actorSess = runtime.bus.sessions.get(actor);
    const grantedRooms = new Set<string>();
    if (!actorSess?.archivedAt) {
      const ctx = runtime.modules.service<Context>("context");
      const now = Date.now();
      const grants = runtime.store.records<{
        id?: string;
        state?: string;
        expiresAt?: string;
        recipient?: { sessionId: string; epoch?: number };
        sources?: { source: string }[];
      }>("historyGrants");
      for (const g of grants.values()) {
        if (!g || g.recipient?.sessionId !== actor || g.state === "revoked" || g.state === "finished") continue;
        if (g.expiresAt && Date.parse(g.expiresAt) <= now) continue;
        if (actorSess && g.recipient?.epoch !== undefined && (actorSess.bindingEpoch ?? 1) !== g.recipient.epoch) continue;
        if (g.id && ctx && !ctx.isGrantLive(g.id)) continue;
        for (const part of g.sources ?? []) {
          if (runtime.bus.conversations.get(part.source)?.kind === "room") grantedRooms.add(part.source);
        }
      }
    }
    for (const c of runtime.bus.conversations.values()) {
      if (c.kind !== "room") continue;
      if (!runtime.modules.member(c.id, actor) && !grantedRooms.has(c.id)) continue;
      roomTrust.push([c.id, runtime.modules.roomTrustTopology(c.id)]);
    }
    roomTrust.sort((a, b) => a[0].localeCompare(b[0]));
  }
  return createHash("sha256")
    .update(JSON.stringify(["reader_catalog/v1", modules, tools, actor ?? null, paired, roomTrust]))
    .digest("hex");
}
export function readerCatalog(runtime: DaemonRuntime, actor?: string) {
  const catalog = runtime.modules.catalog("reader", undefined, "reader");
  return {
    modules: catalog.modules.filter((m) => m === "context"),
    tools: catalog.tools.filter((t) => readerTools.has(t.name)),
    revision: readerCatalogRevision(runtime, actor),
  };
}

function workOrThrow(runtime: DaemonRuntime): WorkService {
  const work = runtime.modules.service<WorkService>("work");
  requireThat(work, "module_unavailable");
  return work;
}

function contextOrThrow(runtime: DaemonRuntime): Context {
  const ctx = runtime.modules.service<Context>("context");
  requireThat(ctx, "module_unavailable");
  return ctx;
}

function trackToolRequest(res: ServerResponse, guard?: () => boolean) {
  let closed = false;
  const onClose = () => { if (!res.writableEnded) closed = true; };
  res.once("close", onClose);
  const recheck = () => {
    requireThat(!closed && !res.destroyed, "request_aborted", 499);
    if (guard) requireThat(guard(), "turn_consent_changed", 403);
  };
  return { recheck, cleanup: () => res.off("close", onClose) };
}

function finalizeToolResult<T>(value: T, cleanup: () => void): T {
  if (value && typeof value === "object" && "then" in value &&
    typeof (value as PromiseLike<unknown>).then === "function") {
    return Promise.resolve(value).finally(cleanup) as unknown as T;
  }
  cleanup();
  return value;
}

function guessMime(name: string) {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  const known: Record<string, string> = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
    pdf: "application/pdf", json: "application/json",
  };
  if (known[ext]) return known[ext];
  return /^(md|markdown|txt|log|csv|tsv|ya?ml|toml|ini|xml|html?|css|[cm]?[jt]sx?|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sh|zsh|bash|sql|diff|patch)$/.test(ext)
    ? "text/plain"
    : "application/octet-stream";
}

function nativeTurn(runtime: DaemonRuntime, session: Session, id: string) {
  return runtime.native.find((a) => a.id === session.adapterId)?.activeTurn(session, id);
}

function sessionOrThrow(runtime: DaemonRuntime, id: string) {
  const session = runtime.bus.sessions.get(id);
  if (!session || session.archivedAt) throw new HttpError(404, `session not found: ${id}`);
  return session;
}

function participantOf(runtime: DaemonRuntime, sessionId: string) {
  const participant = [...runtime.bus.participants.values()].find((p) => p.sessionId === sessionId);
  if (!participant) throw new HttpError(404, `participant not found for session: ${sessionId}`);
  return participant;
}

function artifactRange(artifact: Artifact, via: "artifact_get" | "artifact_download" | "materialize") {
  return {
    via,
    ref: `artifact:${artifact.id}@${artifact.version}`,
    hash: artifact.hash,
    start: 0,
    end: artifact.byteSize,
    total: artifact.byteSize,
  };
}

function knownAdapter(runtime: DaemonRuntime, adapterId: string) {
  const known = [runtime.inbox.id, ...runtime.native.map((a) => a.id)];
  if (!known.includes(adapterId))
    throw new HttpError(400, `unknown adapterId ${adapterId}; known: ${known.join(", ")}`);
  return adapterId;
}

function uniqueAlias(runtime: DaemonRuntime, base: string) {
  const taken = new Set([...runtime.bus.sessions.values()].map((s) => s.alias));
  if (!taken.has(base)) return base;
  for (let i = 2; ; i += 1) if (!taken.has(`${base}${i}`)) return `${base}${i}`;
}

function slugAlias(raw: string) {
  const fromTitle = raw.normalize("NFKD").replace(/[^\w\s-]+/g, " ").trim().toLowerCase().replace(
    /[\s_]+/g,
    "-",
  ).replace(
    /^-+|-+$/g,
    "",
  ).slice(
    0,
    24,
  ).replace(
    /-+$/g,
    "",
  );
  if (fromTitle && !/^[0-9a-f-]{8,}$/i.test(fromTitle)) return fromTitle;
  return raw.replace(/[^\w-]/g, "").replace(/-/g, "").slice(0, 12) || "session";
}

function looksLikeRawIdAlias(alias: string) {
  return /-$/.test(alias) || /^[0-9a-f]{8}-[0-9a-f]{4}/i.test(alias) || /^[0-9a-f]{12,}$/i.test(alias);
}

export function healSessionAliases(runtime: DaemonRuntime) {
  for (const session of runtime.bus.sessions.values()) {
    if (session.archivedAt || !looksLikeRawIdAlias(session.alias)) continue;
    const next = uniqueAlias(runtime, slugAlias(session.displayName || session.nativeIdentity));
    if (next === session.alias) continue;
    try { runtime.bus.updateSession({ sessionId: session.id, alias: next }); } catch { /* race */ }
  }
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new HttpError(400, `${name} required`);
  return value;
}

function optionalInt(value: unknown) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number(value);
  throw new HttpError(400, "integer budget required");
}

function policyRevision(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new PolicyChanged();
  return value;
}

// ── Pairing, Owner Auth, Health, Modules & Access ──
route("GET", "/api/pair/catalog", ({ runtime }) => readerCatalog(runtime));
route("POST", "/api/pair/request", ({ runtime, body }) => {
  requireThat(runtime.modules.has("context"), "module_unavailable");
  return runtime.bindings.challenge(requireString(body.commitment, "commitment"));
}, false);
route("POST", "/api/pair/claim", ({ runtime, body }) => {
  requireThat(runtime.modules.has("context"), "module_unavailable");
  return runtime.bindings.redeem(requireString(body.code, "code"), requireString(body.proof, "proof"));
}, false);
route("POST", "/api/owner/confirm-reader", ({ runtime, body }) => {
  requireThat(runtime.modules.has("context"), "module_unavailable");
  const code = requireString(body.code, "code");
  return runtime.store.command(runtime.bus, (tx) => {
    const confirmed = runtime.bindings.confirm(tx, code, () => {
      if (body.sessionId !== undefined)
        return { sessionId: requireString(body.sessionId, "sessionId"), epoch: body.epoch };
      const nativeIdentity = randomUUID();
      const name = requireString(body.name, "name").trim().slice(0, 100);
      requireThat(name, "reader_name_required", 422);
      const { session } = runtime.bus.registerSession({
        session: {
          id: "s_reader_" + nativeIdentity, alias: uniqueAlias(runtime, slugAlias(name) || "reader"),
          provider: "reader", harness: "mcp", host: "external", adapterId: "paired-reader",
          nativeIdentity, displayName: name, communicationEnabled: true,
        },
        runtime: { writable: false },
      });
      return { sessionId: session.id, epoch: session.bindingEpoch ?? 1 };
    });
    // a11y-check-SEAT-READER-BYPASS: atomically downgrade every `personal_team` room exposed to this
    // newly confirmed external reader (either as a room member seat or via active outbound cross-room share).
    let downgraded = false;
    for (const conv of runtime.bus.conversations.values()) {
      if (conv.kind !== "room" || conv.trustTopology !== "personal_team") continue;
      if (
        runtime.modules.hasActiveExternalReader(conv.id) ||
        runtime.modules.hasOutboundCrossRoomShare(conv.id)
      ) {
        runtime.modules.downgradePersonalTeam(tx, conv.id, "external_reader_paired");
        downgraded = true;
      }
    }
    // W12-OBS-P3-02: Emit `reader_access` symmetrically with `/api/owner/disconnect-reader`.
    runtime.bus.moduleChanged("reader_access", confirmed.sessionId);
    if (!downgraded) {
      runtime.bus.moduleChanged("room_trust", confirmed.sessionId);
    }
    return confirmed;
  });
}, false);
route("GET", "/api/owner/readers", ({ runtime }) => runtime.bindings.readerAccess());
route("GET", "/api/owner/status", ({ runtime, req }) => ({
  connected: Boolean(runtime.bindings.validUntil(req)),
  revoked: runtime.bindings.browserRevoked,
}));
route(
  "POST",
  "/api/owner/disconnect-reader",
  ({ runtime, body }) => {
    const sessionId = requireString(body.sessionId, "sessionId");
    runtime.bindings.disconnect(sessionId);
    runtime.bus.moduleChanged("reader_access", sessionId);
    runtime.bus.moduleChanged("room_trust", sessionId);
  },
  true,
);
route("POST", "/api/owner/issue", ({ runtime, req }) => {
  requireThat(runtime.bindings.owner(req.headers.authorization), "local_owner_required", 403);
  return runtime.bindings.issue();
}, false);
route("POST", "/api/owner/connect", ({ runtime, req, res, body }) => {
  requireThat(req.headers.origin && req.headers["sec-fetch-site"] === "same-origin", "local_origin_required", 403);
  const cookie = runtime.bindings.connect(body.code, req.headers.origin);
  requireThat(cookie, "invalid_or_expired_code", 401);
  // W11-OBS-P3-03: Only invoke foreground() AFTER validating the pairing code.
  runtime.modules.foreground();
  res.setHeader("Set-Cookie", cookie);
  return { ok: true };
}, false);
route("POST", "/api/owner/disconnect", ({ runtime, res }) => {
  const clearCookie = runtime.bindings.revokeBrowserSessions();
  res.setHeader("Set-Cookie", clearCookie);
  return { ok: true };
}, false);
route("GET", "/api/health", () => ({ ok: true, service: "keelbay-daemon" }));
route("GET", "/api/needs-you", ({ runtime }) => {
  const workSvc = runtime.modules.service<WorkService>("work");
  const learning = runtime.modules.service<Registry>("learning");
  const projectByRoom = new Map<string, string>();
  for (const proj of runtime.store.records<{
    id: string;
    sources: string[];
    archived?: boolean;
  }>("projects").values()) {
    if (proj.archived) continue;
    for (const src of proj.sources) projectByRoom.set(src, proj.id);
  }
  const conversations: Array<NeedsYouInput["conversations"][number]> = [...runtime.bus.conversations.values()].map((c) => {
    const dmSession = c.kind === "direct" && c.id.startsWith("dm_")
      ? runtime.bus.sessions.get(c.id.slice(3))
      : undefined;
    const latest = runtime.bus.messagePage(c.id, 1).messages[0];
    return {
      id: c.id,
      title: c.title,
      ...(projectByRoom.has(c.id) ? { project: projectByRoom.get(c.id) } : {}),
      archived: Boolean(dmSession?.archivedAt),
      unread: false,
      updated: latest ? Date.parse(latest.createdAt) || 0 : 0,
    };
  });
  const proposals: Array<NeedsYouInput["proposals"][number]> = [];
  if (learning) {
    for (const v of learning.allVersions()) {
      if (learning.status(v) !== "candidate") continue;
      proposals.push({
        id: v.id,
        assetId: v.assetId,
        kind: v.kind,
        topic: v.topic,
        standing: "waiting",
        created: Date.parse(v.createdAt) || 0,
        ...(v.scope.kind === "room" && v.scope.id ? { roomId: v.scope.id } : {}),
        ...(v.scope.kind === "project" && v.scope.id ? { projects: [v.scope.id] } : {}),
      });
    }
  }
  const questions: Array<NeedsYouInput["questions"][number]> = [];
  const works: Array<NeedsYouInput["work"][number]> = [];
  if (workSvc) {
    runtime.modules.withinRead(() => {
      for (const w of runtime.store.records<Work>("work").values()) {
        if (w.control === "cancelled") {
          const lastAttempt = w.attempts.at(-1);
          const updatedStr = lastAttempt?.submittedAt ?? lastAttempt?.createdAt ?? "";
          works.push({
            conversation: w.roomId,
            workId: w.workId,
            goal: w.objective,
            state: "cancelled",
            updated: Date.parse(updatedStr) || 0,
          });
          continue;
        }
        const progress = workSvc.ownerProgress(w.workId);
        const workState = progress?.state ?? w.control;
        // Single source of truth aligned with roomQuestions() (`D2V2-01`):
        // only an active awaiting_answer work with a live unanswered currentQuestion(w) emits an `answer` item.
        const pendingQ = workState === "awaiting_answer" ? currentQuestion(w, runtime.modules) : undefined;
        if (pendingQ && !pendingQ.answer) {
          questions.push({
            conversation: w.roomId,
            workId: w.workId,
            questionId: pendingQ.id,
            text: pendingQ.question,
            asked: Date.parse(pendingQ.at) || 0,
          });
        } else {
          const lastAttempt = w.attempts.at(-1);
          const updatedStr = lastAttempt?.submittedAt ?? lastAttempt?.createdAt ?? "";
          works.push({
            conversation: w.roomId,
            workId: w.workId,
            goal: w.objective,
            state: workState,
            updated: Date.parse(updatedStr) || 0,
          });
        }
      }
    });
  }
  const failures: Array<NeedsYouInput["failures"][number]> = [];
  for (const d of runtime.bus.deliveries) {
    if (d.state !== "failed") continue;
    const msg = runtime.bus.getMessage(d.messageId);
    failures.push({
      conversation: d.conversationId,
      id: d.id,
      label: d.detail ?? d.reason ?? "delivery_failed",
      outcome: "failed",
      at: Date.parse(d.nextAttemptAt ?? msg?.createdAt ?? "") || 0,
    });
  }
  return needsYouOf({ conversations, proposals, questions, work: works, failures });
});
route("GET", "/api/modules", ({ runtime }) => runtime.modules.catalog());
route("GET", "/api/rooms/:id/audience", ({ runtime, params: [id] }) => {
  const conv = runtime.bus.conversations.get(id!);
  requireThat(conv, "unavailable", 404);
  return conv.kind === "room" ? roomAudiences(runtime.modules, [conv.id])[conv.id] : null;
});
route("GET", "/api/rooms/:id/access", ({ runtime, params: [roomId] }) => {
  requireThat(runtime.bus.conversations.get(roomId!)?.kind === "room", "unavailable", 404);
  const work = runtime.modules.service<WorkService>("work");
  const { revision, auto } = runtime.modules.roomAccessView(roomId!, work?.autoImpact.bind(work));
  return {
    revision, auto,
    codex: [...runtime.bus.sessions.keys()].flatMap((id) => runtime.modules.codexAccess(roomId!, id) ?? []),
    grants: [...runtime.bus.sessions.keys()].flatMap((id) => runtime.modules.grant(roomId!, id) ?? []),
    shares: runtime.modules.service<Context>("context")?.active(roomId!) ?? [],
    historicalPresetWorks: work?.historicalPresetWorkCounts(roomId!) ?? {},
  };
});
route("POST", "/api/access/work", ({ runtime, body }) => {
  requireThat(runtime.modules.has("work"), "module_unavailable");
  const parsed = workAccessSchema.parse(body);
  if (parsed.mode === "auto_preset") {
    const work = runtime.modules.service<WorkService>("work");
    return {
      ...runtime.modules.applyAutoPreset(parsed, work?.autoImpact.bind(work)),
      shares: runtime.modules.service<Context>("context")?.active(parsed.roomId) ?? [],
      historicalPresetWorks: work?.historicalPresetWorkCounts(parsed.roomId) ?? {},
    };
  }
  return runtime.modules.authorize(parsed);
}, false);
route(
  "POST",
  "/api/access/context",
  ({ runtime, body }) => contextOrThrow(runtime).share(shareSchema.parse(body)),
  false,
);

// ── Worktrees, Trust Policy, Trace, Aside, HandoffBrief & AuditProjection ──
route("GET", "/api/worktrees", ({ runtime, url }) => {
  const status = url.searchParams.get("status");
  return {
    worktrees: workOrThrow(runtime).worktrees.list({
      workId: url.searchParams.get("workId") ?? undefined,
      sessionId: url.searchParams.get("sessionId") ?? undefined,
      status: status === "active" || status === "dirty" || status === "removing" || status === "archived"
        ? status
        : undefined,
    }),
  };
});
route("GET", "/api/worktrees/:id/diff", ({ runtime, params }) => workOrThrow(runtime).worktrees.diff(params[0]!));
route("POST", "/api/worktrees", ({ runtime, body }) => {
  const wt = workOrThrow(runtime).worktrees;
  const { mode, ...rest } = body;
  return mode === "register"
    ? wt.registerWorktree(worktreeRegisterSchema.parse(rest))
    : wt.createWorktree(worktreeCreateSchema.parse(rest));
}, false);
route("POST", "/api/worktrees/:id/bind", ({ runtime, params, body }) =>
  workOrThrow(runtime).worktrees.bind(worktreeBindSchema.parse({
    worktreeId: params[0]!,
    ...(body.boundSessionId !== undefined ? { boundSessionId: body.boundSessionId } : {}),
    ...(body.boundWorkId !== undefined ? { boundWorkId: body.boundWorkId } : {}),
    ...(body.boundStepId !== undefined ? { boundStepId: body.boundStepId } : {}),
  })), false);
route("DELETE", "/api/worktrees/:id", ({ runtime, params, url, body }) =>
  workOrThrow(runtime).worktrees.removeWorktree(
    params[0]!,
    { confirmOwner: url.searchParams.get("confirmOwner") === "true" || body.confirmOwner === true },
  ), false);
route("POST", "/api/worktrees/:id/rebind", ({ runtime, params, body }) =>
  workOrThrow(runtime).worktrees.rebind(worktreeRebindSchema.parse({
    worktreeId: params[0]!, toSessionId: body.toSessionId,
    ...(body.workId !== undefined ? { workId: body.workId } : {}),
    ...(body.stepId !== undefined ? { stepId: body.stepId } : {}),
  })), false);
route(
  "POST",
  "/api/worktrees/ensure-managed",
  ({ runtime, body }) => workOrThrow(runtime).worktrees.ensureManagedForStep(worktreeEnsureManagedSchema.parse(body)),
  false,
);
route(
  "POST",
  "/api/worktrees/cleanup-managed",
  ({ runtime, body }) => workOrThrow(runtime).worktrees.autoCleanupManaged(worktreeCleanupSchema.parse(body).workId),
  false,
);
route(
  "GET",
  "/api/projects/:id/trust-policy",
  ({ runtime, params }) => contextOrThrow(runtime).getProjectTrustPolicy(params[0]!),
);
route(
  "POST",
  "/api/projects/:id/trust-policy",
  ({ runtime, params, body }) => contextOrThrow(runtime).setProjectTrustPolicy(projectTrustPolicySchema.parse({
    ...body,
    projectId: params[0]!,
  })),
  false,
);
route(
  "DELETE",
  "/api/projects/:id/trust-policy",
  ({ runtime, params }) => contextOrThrow(runtime).revokeProjectTrustPolicy(params[0]!),
  false,
);
route("GET", "/api/trace/resolve", ({ runtime, url }) => {
  const lim = url.searchParams.get("limit");
  return workOrThrow(runtime).traceGraph.resolve("user", traceResolveSchema.parse({
    projectId: url.searchParams.get("projectId") ?? undefined,
    roomId: url.searchParams.get("roomId") ?? undefined,
    traceId: url.searchParams.get("traceId") ?? undefined,
    workId: url.searchParams.get("workId") ?? undefined,
    query: url.searchParams.get("query") ?? undefined,
    ...(lim ? { limit: Number(lim) } : {}),
  }));
});
route("GET", "/api/works/:id/audit-markdown", ({ runtime, params, url }) => {
  const proj = workOrThrow(runtime).auditProjection.project("user", { workId: params[0]!, format: "markdown" });
  const md = proj.markdown ?? "";
  const buf = Buffer.from(md, "utf8");
  const safeId = params[0]!.replace(/[^A-Za-z0-9._-]/g, "_");
  const filename = proj.revision > 1 ? `audit-${safeId}-rev${proj.revision}.md` : `audit-${safeId}.md`;
  return new RawBody(buf, "text/markdown; charset=utf-8", filename, {
    disposition: url.searchParams.get("download") === "1" ? "attachment" : "inline",
    headers: {
      "Cache-Control": "no-store", "X-Keelbay-Derived-Only": "true", "X-Keelbay-Policy-Epoch": String(proj.policyEpoch),
      "X-Keelbay-Markdown-Bytes": String(buf.byteLength), "X-Keelbay-Markdown-Lines": String(proj.markdownLines ?? (md
        ? md.split("\n").length
        : 0)),
    },
  });
});
route(
  "POST",
  "/api/aside/ask",
  ({ runtime, body }) => workOrThrow(runtime).aside.ask("user", asideAskSchema.parse(body)),
  false,
);
route("GET", "/api/handoff-brief", ({ runtime, url }) => workOrThrow(runtime).handoffBrief.build("user", handoffBriefSchema.parse({
  projectId: url.searchParams.get("projectId") ?? undefined,
  roomId: url.searchParams.get("roomId") ?? undefined,
  workId: url.searchParams.get("workId") ?? undefined,
})));
route("GET", "/api/works/:id/audit-projection", ({ runtime, params, url }) => {
  const fmt = url.searchParams.get("format");
  return workOrThrow(runtime).auditProjection.project("user", auditProjectionSchema.parse({
    workId: params[0]!, format: fmt === "json" || fmt === "markdown" || fmt === "both" ? fmt : undefined,
  }));
});

// ── Owner & Agent Tool Invocation ──
route("POST", "/api/tools/:name", ({ runtime, params, body, res }) => {
  const { recheck, cleanup } = trackToolRequest(res);
  try { return finalizeToolResult(runtime.modules.call("user", params[0]!, body, recheck), cleanup); }
  catch (err) {
    cleanup();
    throw err;
  }
}, false);
route("GET", "/api/agent/:session/tools", ({ runtime, params, url, req, res, reader }) => {
  const actor = params[0]!;
  const watch = url.searchParams.get("watch");
  if (reader) {
    if (watch === null) return readerCatalog(runtime, actor);
    requireThat(/^[a-f0-9]{64}$/.test(watch), "invalid_catalog_revision", 422);
    return waitForCatalog(runtime, actor, watch, res, () => {
      requireThat(runtime.bindings.reader(actor, req.headers.authorization), "identity_required", 401);
      return readerCatalogRevision(runtime, actor);
    });
  }
  const turn = req.headers["x-keelbay-turn"];
  requireThat(!Array.isArray(turn), "identity_required", 401);
  const scope = turn ? runtime.bindings.turnScope(turn) : undefined;
  const active = turn && nativeTurn(runtime, sessionOrThrow(runtime, actor), turn);
  const dispatch = active ? runtime.bus.getMessage(active.messageId)?.dispatch?.module : undefined;
  if (watch === null) {
    const catalog = runtime.modules.catalog(actor, scope?.tools(), "agent", scope?.omitInputs, dispatch);
    if (scope) scope.connected = true;
    const assignment = turn && scope && runtime.bindings.assignment(turn);
    return assignment ? { ...catalog, assignment } : catalog;
  }
  requireThat(/^[a-f0-9]{64}$/.test(watch), "invalid_catalog_revision", 422);
  return waitForCatalog(runtime, actor, watch, res, () => {
    requireThat(runtime.bindings.accepts(actor, req.headers.authorization, turn), "identity_required", 401);
    return runtime.modules.catalogRevision(actor, scope?.tools(), scope?.omitInputs, dispatch);
  });
});
route("POST", "/api/agent/:session/tools/:name", ({ runtime, params, body, req, res, reader }) => {
  const turn = req.headers["x-keelbay-turn"];
  const guard = typeof turn === "string" ? runtime.bindings.toolGuard(turn, params[1]!, body) : undefined;
  const origin = typeof turn === "string" ? {
    id: turn, messageId: nativeTurn(runtime, sessionOrThrow(runtime, params[0]!), turn)?.messageId,
    assignment: runtime.bindings.assignment(turn), agentPin: runtime.bindings.agentPin(turn),
    allowed: runtime.bindings.turnScope(turn)?.tools(),
  } : undefined;
  const { recheck, cleanup } = trackToolRequest(res, guard || undefined);
  try {
    return finalizeToolResult(runtime.modules.call(params[0]!, params[1]!, body, recheck, origin, reader), cleanup);
  }
  catch (err) {
    cleanup();
    throw err;
  }
}, false);

// ── Snapshot & Discovery ──
const snapshotRequest = z.strictObject({
  artifactRevision: z.int().nonnegative().optional(),
  inspectMessage: z.string().min(1).optional(),
  followWork: z.string().uuid().optional(),
  watchResults: resultWatch.optional(),
  watchDispatches: z.array(z.string().min(1)).optional(),
  watch: z.array(z.strictObject({ workId: z.string().uuid(), id: z.string().uuid() })).optional(),
  cursor: z.strictObject({
    instance: z.string().uuid(),
    revision: z.int().nonnegative(),
    event: z.int().nonnegative(),
  }),
  windows: z.array(z.strictObject({
    id: z.string().min(1),
    fromSeq: z.int().positive(),
    expanded: z.boolean().optional(),
  })),
  earlier: z.string().min(1).optional(),
});
const workspaceView: Handler = ({ runtime, body, req }) => {
  const request = req.method === "POST" ? snapshotRequest.parse(body) : undefined;
  const snapshot = snapshotForUi(runtime.bus, undefined, request);
  const work = runtime.modules.service<WorkService>("work");
  const workTitles: Record<string, string> = Object.create(null);
  if (work) {
    const describe = (m: Message | undefined) => {
      if (m?.dispatch?.module !== "work" || !m.traceId.startsWith("work_")) return;
      const wid = m.traceId.slice(5);
      if (workTitles[wid]) return;
      const task = work.get(wid);
      if (!task || task.roomId !== m.conversationId) return;
      workTitles[wid] = workDisplayTitle(task);
    };
    snapshot.messages.forEach(describe);
    snapshot.inspection?.messages.forEach(describe);
    for (const id of request?.watchDispatches ?? []) describe(runtime.bus.getMessage(id));
  }
  const refs = snapshot.messages.flatMap((m) => (m.acceptanceRef ? [m.acceptanceRef] : []));
  for (const m of snapshot.inspection?.messages ?? []) if (m.acceptanceRef) refs.push(m.acceptanceRef);
  const sameInstance = request?.cursor.instance === snapshot.cursor.instance;
  if (sameInstance && request?.watch) refs.push(...request.watch);
  const follow = sameInstance ? request?.followWork : undefined;
  const watched = sameInstance ? request?.watchResults : undefined;
  const roomAuto: RoomAutoSummary = Object.create(null);
  for (const conv of snapshot.conversations) {
    if (conv.kind !== "room") continue;
    conv.trustTopology = runtime.modules.roomTrustTopology(conv.id);
    const { auto, revision } = runtime.modules.roomAccessView(conv.id);
    roomAuto[conv.id] = {
      revision,
      enabled: auto.enabled,
      mode: auto.mode,
      ...(auto.delegateSessionId ? { delegateSessionId: auto.delegateSessionId } : {}),
    };
  }
  const status = work ? runtime.modules.inspect(() => ({
    roomQuestions: work.roomQuestions(), roomDeliveries: work.roomDeliveries(),
    resultStamps: watched && work.results.stamps(watched), decisions: work.acceptance.decisions(refs),
    workProgress: follow ? work.ownerProgress(follow) : undefined,
  })) : { decisions: {} };
  const resumeOptions = snapshot.sessions.filter((s) => !s.archivedAt &&
    runtime.native.some((a) => a.canOfferResume(s))).map((s) => s.id);
  const usageOptions = snapshot.sessions.filter((s) => runtime.native.some((a) => a.canCheckUsage(s))).map((s) => s.id);
  const roomActiveWorks: Record<string, number> = Object.create(null);
  if (work) {
    for (const w of runtime.store.records<Work>("work").values()) {
      if (w.control === "active") roomActiveWorks[w.roomId] = (roomActiveWorks[w.roomId] ?? 0) + 1;
    }
  }
  const sessionAgents: Record<string, { agentId: string; name: string; revision: number }> = Object.create(null);
  if (runtime.modules.has("agents")) {
    for (const s of snapshot.sessions) {
      if (s.archivedAt) continue;
      const pin = runtime.modules.agentPin(s.id);
      const attr = pin ? runtime.modules.agentAttribution(pin) : undefined;
      if (attr?.name) sessionAgents[s.id] = { agentId: attr.agentId, name: attr.name, revision: attr.revision };
    }
  }
  const audiences = roomAudiences(runtime.modules, Object.keys(roomAuto));
  const roomExternalReaders: Record<string, boolean> = Object.create(null);
  for (const rid of Object.keys(roomAuto)) {
    if (
      runtime.modules.hasActiveExternalReader(rid) ||
      Boolean(audiences[rid]?.readers.some((r) => runtime.modules.isExternalReaderSession(r.id)))
    ) {
      roomExternalReaders[rid] = true;
    }
  }
  return {
    ...snapshot, ...status, policyEpoch: runtime.store.provenance.epoch, deliveryRevision: runtime.deliveryRevision(),
    workTitles, roomAuto, roomActiveWorks, sessionAgents, roomAudiences: audiences, roomExternalReaders,
    modules: runtime.modules.catalog().modules, resumeOptions, usageOptions,
  };
};
route("GET", "/api/snapshot", workspaceView);
route("POST", "/api/snapshot", workspaceView, false);
route("GET", "/api/discover", async ({ runtime }) => {
  const endpoints = await runtime.refreshDiscovery();
  const bound = new Set([...runtime.bus.sessions.values()].map((s) => `${s.provider}:${s.nativeIdentity}`));
  return { endpoints: endpoints.map((e) => ({ ...e, registered: bound.has(`${e.provider}:${e.nativeSessionId}`) })) };
});

// ── Sessions, Deliveries & Rooms ──
route("POST", "/api/sessions", async ({ runtime, body }) => {
  const provider = requireString(body.provider, "provider");
  const nativeIdentity = requireString(body.nativeIdentity, "nativeIdentity");
  if ([...runtime.bus.sessions.values()].some((s) => s.provider === provider && s.nativeIdentity === nativeIdentity)) {
    throw new HttpError(409, "session already registered");
  }
  const adapterId = body.adapterId ? knownAdapter(runtime, String(body.adapterId)) : undefined;
  const harness = String(body.harness ?? "cli");
  const host = String(body.host ?? "terminal");
  requireThat(
    /^[A-Za-z0-9_-]{1,48}$/.test(provider) && /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(nativeIdentity),
    "invalid_identity",
    422,
  );
  requireThat(
    /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$/.test(harness) && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$/.test(host),
    "invalid_session_metadata",
    422,
  );
  const id = `s_${provider}_${nativeIdentity.replace(/[^\w-]/g, "")}`.slice(0, 48);
  requireThat(!runtime.bus.sessions.has(id), "ambiguous_session_id", 409);
  const alias = uniqueAlias(runtime, slugAlias(String(body.alias || body.displayName || nativeIdentity)) || "session");
  const { session } = runtime.bus.registerSession({
    session: {
      id,
      provider,
      harness,
      host,
      nativeIdentity,
      displayName: String(body.displayName ?? `${provider} · ${nativeIdentity}`),
      alias,
      communicationEnabled: true,
      adapterId,
      workdir: body.workdir ? String(body.workdir) : undefined,
    },
    participantId: `p_${id.slice(2)}`,
  });
  await runtime.syncNative(session.id);
  return session;
});
route("POST", "/api/sessions/:id/rebind", ({ runtime, params, body }) => {
  const current = sessionOrThrow(runtime, params[0]!);
  if (body.nativeIdentity) {
    requireThat(/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(String(body.nativeIdentity)), "invalid_identity", 422);
    requireThat(
      ![...runtime.bus.sessions.values()].some((s) => s.id !== current.id && s.provider === current.provider &&
        s.nativeIdentity === body.nativeIdentity),
      "session_already_registered",
      409,
    );
  }
  return runtime.bus.rebindSession({
    sessionId: params[0]!, nativeIdentity: body.nativeIdentity ? String(body.nativeIdentity) : undefined,
    adapterId: body.adapterId ? knownAdapter(runtime, String(body.adapterId)) : undefined,
    workdir: body.workdir ? String(body.workdir) : undefined,
  });
});
route(
  "POST",
  "/api/sessions/:id/confirm-binding",
  async ({ runtime, params }) => ({ deliveries: await runtime.bus.confirmBinding(params[0]!) }),
);
route("POST", "/api/sessions/:id/interrupt", ({ runtime, params }) => ({ interrupted: runtime.interrupt(params[0]!) }));
route("GET", "/api/sessions/:id/native", ({ runtime, params, url }) => {
  const id = params[0]!;
  const session = sessionOrThrow(runtime, id);
  const requested = Number(url.searchParams.get("limit") ?? 200);
  requireThat(Number.isSafeInteger(requested) && requested > 0, "invalid_limit", 422);
  const limit = Math.min(requested, 1000);
  const events = runtime.bus.listNativeEvents(id, limit + 1);
  const cp = runtime.bus.nativeCheckpoints.get(id);
  return {
    events: events.slice(-limit),
    hasEarlier: events.length > limit,
    bindingEpoch: session.bindingEpoch ?? 1,
    checkpoint: cp ? syncView(cp) : null,
  };
});
route("GET", "/api/deliveries/:id/native", ({ runtime, params, url }) => {
  const turn = runtime.store.nativeArchive.turn(runtime.bus, params[0]!, url.searchParams.get("after") ?? undefined);
  const saved = url.searchParams.get("saved") === "1";
  if (!turn || (saved && !turn.previousSource)) throw new HttpError(404, "native_turn_unavailable");
  if (turn.previousSource && !saved) throw new HttpError(409, "native_source_changed");
  return turn;
});
route("GET", "/api/deliveries/:id/context", ({ runtime, params }) => {
  const snap = runtime.bus.contextSnapshots.get(params[0]!);
  if (!snap) throw new HttpError(404, `no compiled context for delivery ${params[0]}`);
  return snap;
});
route("GET", "/api/conversations/:id/messages", ({ runtime, params, url }) => {
  if (!runtime.bus.conversations.has(params[0]!)) throw new HttpError(404, `conversation not found: ${params[0]}`);
  return historyPage(
    runtime.bus,
    params[0]!,
    Number(url.searchParams.get("beforeSeq") ?? Number.POSITIVE_INFINITY),
    Math.min(Math.max(Number(url.searchParams.get("limit") ?? 100), 1), 500),
  );
});
route("POST", "/api/deliveries/:id/retry-uncertain", ({ runtime, params, body }) => {
  requireThat(body.acceptDuplicateRisk === true, "duplicate_risk_confirmation_required", 422);
  return runtime.bus.retryUncertain(params[0]!, {
    submissionId: requireString(
      body.submissionId,
      "submissionId",
    ), recipient: requireString(
      body.recipient,
      "recipient",
    ),
    reason: requireString(body.reason, "reason"), expiresAt: body.expiresAt, acceptDuplicateRisk: true,
  });
}, false);
route(
  "POST",
  "/api/deliveries/:id/queue",
  ({ runtime, params, body }) => runtime.bus.submitToIde(params[0]!, body.revision, body.submissionId),
  false,
);
route(
  "POST",
  "/api/deliveries/:id/cancel",
  ({ runtime, params }) => runtime.bus.cancelDelivery({ deliveryId: params[0]!, actorId: "user" }),
  false,
);
route("POST", "/api/sessions/:id", async ({ runtime, params, body }) => {
  const session = runtime.bus.updateSession({
    sessionId: params[0]!,
    displayName: body.displayName,
    alias: body.alias,
    archived: body.archived,
  });
  if (body.displayName === undefined) return session;
  const nativeRenameError = await runtime.renameNative(session.id).then(
    () => undefined,
    (err: unknown) => (err instanceof Error ? err.message : String(err)),
  );
  return { ...runtime.bus.sessions.get(session.id)!, ...(nativeRenameError ? { nativeRenameError } : {}) };
});
route("POST", "/api/sessions/:id/usage", async ({ runtime, params, body, req }) => {
  const { epoch, revision } = z.strictObject({
    epoch: z.int().positive(),
    revision: z.int().nonnegative(),
  }).parse(body);
  const current = () => {
    requireThat(!runtime.store.isClosed && runtime.bindings.validUntil(req), "owner_required", 403);
    const seat = sessionOrThrow(runtime, params[0]!);
    requireThat(
      (seat.bindingEpoch ?? 1) === epoch && (seat.nativeResume?.revision ?? 0) === revision,
      "session_access_changed",
      409,
    );
    return runtime.native.find((a) => a.canCheckUsage(seat));
  };
  const adapter = current();
  requireThat(adapter, "unsupported_adapter", 409);
  const observation = await adapter.checkUsage();
  requireThat(adapter === current(), "session_access_changed", 409);
  requireThat(observation, "usage_unavailable", 503);
  return observation;
}, false);
route("POST", "/api/sessions/:id/native-access", async ({ runtime, params, body }) => {
  const actor = params[0]!;
  const session = sessionOrThrow(runtime, actor);
  const input = z.strictObject({
    epoch: z.int().positive(),
    revision: z.int().nonnegative(),
    enabled: z.boolean(),
  }).parse(body);
  const adapter = runtime.native.find((a) => a.canOfferResume(session));
  requireThat(adapter, "unsupported_adapter", 409);
  if (input.enabled)
    requireThat(await adapter.verifiedResume(structuredClone(session)), "native_identity_unverified", 409);
  const result = runtime.bus.setNativeResume(actor, input.epoch, input.revision, input.enabled);
  requireThat(result, "session_access_changed", 409);
  if (!input.enabled) runtime.interrupt(actor);
  return result;
}, false);
route(
  "POST",
  "/api/sessions/:id/communication",
  async ({ runtime, params, body }) => ({ deliveries: await runtime.bus.setCommunicationEnabled(
    params[0]!,
    Boolean(body.enabled),
  ) }),
);
route(
  "POST",
  "/api/sessions/:id/ready",
  async ({ runtime, params }) => ({ deliveries: await runtime.bus.markSessionReady(params[0]!) }),
);
route("POST", "/api/sessions/:id/direct", ({ runtime, params }) => runtime.bus.ensureDirectConversation(params[0]!));
route(
  "POST",
  "/api/studio-demo/ensure",
  async ({ runtime }) => {
    await seedDemoRoom(runtime);
    runtime.persist();
    return { ok: true, roomId: "room_dev" };
  },
);
route("POST", "/api/rooms", ({ runtime, body }) => {
  const title = requireString(body.title, "title");
  const trustTopology = z.enum(["shared_boundary", "personal_team"]).optional().parse(body.trustTopology);
  return runtime.bus.createRoom({
    id: `room_${randomUUID()}`,
    title,
    createdBy: "user",
    wakeMode: "swarm",
    ...(trustTopology ? { trustTopology } : {}),
  });
});
route("POST", "/api/rooms/:id/trust-topology", ({ runtime, params, body }) =>
  runtime.modules.setRoomTrustTopology(
    params[0]!,
    z.enum(["shared_boundary", "personal_team"]).parse(body.trustTopology),
  ));
route("POST", "/api/rooms/:id", ({ runtime, params, body }) => {
  if (runtime.bus.conversations.get(params[0]!)?.kind !== "room")
    throw new HttpError(404, `room not found: ${params[0]}`);
  return runtime.bus.renameRoom({ conversationId: params[0]!, title: requireString(body.title, "title") });
});
route("POST", "/api/rooms/:id/wake-mode", ({ runtime, params, body }) =>
  runtime.bus.setWakeMode({
    conversationId: params[0]!,
    mode: body.mode,
    coordinatorParticipantId: body.coordinatorParticipantId,
  }));
route(
  "POST",
  "/api/rooms/:id/pause",
  async ({ runtime, params, body }) => ({
    paused: Boolean(body.paused),
    deliveries: await runtime.bus.setRoomPaused(params[0]!, Boolean(body.paused)),
  }),
);
route("POST", "/api/rooms/:id/policy", async ({ runtime, params, body }) => {
  const conversationId = params[0]!;
  const budgets = Object.fromEntries(TUNABLE_BUDGETS.filter((k) => body[k] !== undefined).map((k) => [
    k,
    optionalInt(body[k]),
  ]));
  if (body.markdown !== undefined) {
    return runtime.bus.publishRoomPolicy({
      conversationId,
      expectedRevision: policyRevision(body.expectedRevision),
      markdown: requireString(body.markdown, "markdown"),
      updatedBy: "user",
      budgets,
    });
  }
  if (Object.keys(budgets).length) {
    await runtime.bus.updateRoomPolicy({
      conversationId,
      ...budgets,
      expectedRevision: body.expectedRevision === undefined ? undefined : policyRevision(body.expectedRevision),
    });
  }
  return {
    document: runtime.bus.getPolicyDocument("room", conversationId),
    policy: await runtime.bus.getRoomPolicy(conversationId),
  };
});
route("POST", "/api/rooms/:id/members", ({ runtime, params, body }) =>
  runtime.bus.joinRoom({
    historyScope: z.enum(["full", "since_join", "none"]).optional().parse(body.historyScope),
    conversationId: params[0]!,
    participantId: requireString(body.participantId, "participantId"),
  }));
route("POST", "/api/rooms/:id/members/:participant/leave", ({ runtime, params }) =>
  runtime.bus.leaveRoom({ conversationId: params[0]!, participantId: params[1]! }));
route("POST", "/api/policy/global", ({ runtime, body }) =>
  runtime.bus.publishPolicy({
    scope: "global",
    expectedRevision: policyRevision(body.expectedRevision),
    id: "KEELBAY",
    markdown: requireString(body.markdown, "markdown"),
    updatedBy: "user",
  }));

// ── Conversations, Messages & Artifacts ──
const expectedRecipients = z.array(z.strictObject({
  recipientSessionId: z.string().min(1),
  bindingEpoch: z.int().positive(),
  membershipEpoch: z.int().positive(),
})).optional();
route("POST", "/api/conversations/:id/send", ({ runtime, params, body }) => {
  if ((body.senderId && body.senderId !== "user") || body.source === "agent") {
    const sender = runtime.bus.participants.get(body.senderId)?.sessionId;
    requireThat(
      sender && isStudioDemoSession(runtime.bus.sessions.get(sender)) && params[0] === "room_dev" &&
        body.source === "agent",
      "identity_required",
      403,
    );
  }
  if (body.idempotencyKey !== undefined) {
    requireThat(
      /^[a-zA-Z0-9_-]{1,128}$/.test(String(body.idempotencyKey)) &&
        !/^(agent_|native_reply_|module_)/.test(String(body.idempotencyKey)),
      "invalid_action_key",
      422,
    );
  }
  return runtime.bus.send({
    conversationId: params[0]!, expectedRecipients: expectedRecipients.parse(body.expectedRecipients),
    senderId: String(body.senderId ?? "user"), target: body.target ?? { kind: "room", id: params[0]! },
    text: requireString(
      body.text,
      "text",
    ), artifactIds: Array.isArray(body.artifactIds)
      ? body.artifactIds.map(String)
      : [],
    mentionParticipantIds: Array.isArray(body.mentionParticipantIds) ? body.mentionParticipantIds.map(String) : [],
    idempotencyKey: String(body.idempotencyKey ?? `api_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`),
    traceId: body.traceId ? String(body.traceId) : undefined,
    causalParentIds: Array.isArray(body.causalParentIds) ? body.causalParentIds.map(String) : undefined,
    source: body.source === "agent" ? "agent" : "user", isManualWake: Boolean(body.isManualWake),
  }, () => {
    const id = params[0]!;
    if (runtime.bus.conversations.get(id)?.kind !== "room") return;
    if (body.expectedAudience !== roomAudiences(runtime.modules, [id])[id]!.revision)
      throw new HttpError(409, "room_audience_changed");
  });
}, false);
route("POST", "/api/conversations/:id/preview", ({ runtime, params, body }) =>
  runtime.bus.previewContext({
    conversationId: params[0]!,
    text: String(body.text ?? ""),
    recipientSessionId: body.recipientSessionId ? String(body.recipientSessionId) : undefined,
    artifactIds: Array.isArray(body.artifactIds) ? body.artifactIds.map(String) : [],
  }), false);
route("POST", "/api/messages/:id/revise", ({ runtime, params, body }): Promise<Message> =>
  runtime.bus.reviseMessage({ messageId: params[0]!, text: requireString(body.text, "text"), actorId: "user" }));
route("POST", "/api/artifacts", ({ runtime, body }) => {
  const name = requireString(body.name, "name").replace(/[\\/:*?"<>|]/g, "_");
  const key = z.uuidv4().optional().safeParse(body.uploadKey);
  requireThat(key.success, "invalid_upload_key", 422);
  return storeArtifact(
    runtime,
    {
      name,
      content: Buffer.from(requireString(body.contentBase64, "contentBase64"), "base64"),
      mime: String(body.mime || guessMime(name)),
      conversationId: body.conversationId ? String(body.conversationId) : undefined,
      uploadKey: key.data?.toLowerCase(),
    },
  );
}, false);
route("GET", "/api/artifacts/:id/content", ({ runtime, params }) => {
  const artifact = runtime.bus.artifacts.get(params[0]!);
  requireThat(artifact, "unavailable", 404);
  const mime = artifact.mime === "application/octet-stream" ? guessMime(artifact.originalName) : artifact.mime;
  const bytes = readArtifact(runtime, artifact);
  runtime.modules.recordReads("user", [artifactRange(artifact, "artifact_download")]);
  return new RawBody(bytes, mime, artifact.originalName);
});

// ── Agent MCP Surface ──
route("GET", "/api/agent/:session/room", ({ runtime, params, req }) => {
  const session = sessionOrThrow(runtime, params[0]!);
  const turnId = req.headers["x-keelbay-turn"];
  const turnScope = typeof turnId === "string" ? runtime.bindings.turnScope(turnId) : undefined;
  // W11-DEFECT-02 (same-class sweep): Confine room discovery to `turnScope.roomId` on room-pinned turns.
  const rooms = runtime.bus
    .activeRoomsForSession(session.id)
    .filter((room) => !turnScope || room.id === turnScope.roomId)
    .map((room) => {
    const policy = runtime.bus.policies.get(room.id)!;
    const state = runtime.bus.roomState.get(room.id)!;
    const members = runtime.bus.memberships
      .filter((m) => m.conversationId === room.id && !m.leftAt)
      .map((m) => runtime.bus.participants.get(m.participantId)?.sessionId)
      .map((id) => (id ? runtime.bus.sessions.get(id) : undefined))
      .filter((s): s is Session => Boolean(s));
    const work = runtime.modules.service<WorkService>("work");
    const grant = work ? runtime.modules.grant(room.id, session.id) : undefined;
    const lead = policy.coordinatorParticipantId
      ? runtime.bus.participants.get(policy.coordinatorParticipantId)?.sessionId
      : undefined;
    return {
      roomId: room.id, title: room.title, trustTopology: runtime.modules.roomTrustTopology(room.id),
      wakeMode: policy.wakeMode, coordinator: lead ? runtime.bus.sessions.get(lead)?.alias ?? null : null,
      youAreCoordinator: lead === session.id,
      work: {
        discover: Boolean(work),
        delegate: Boolean(grant?.delegate),
        plan: Boolean(grant?.delegate && runtime.modules.has("plan")),
        auto: Boolean(grant?.auto && runtime.modules.has("plan")),
        accept: Boolean(grant?.accept),
      },
      paused: state.paused, rounds: `${state.rounds}/${policy.maxAutoRounds}`,
      members: members.map((m) => {
        const adapter = (m.adapterId
          ? runtime.native.find((a) => a.id === m.adapterId)
          : undefined) ?? (m.adapterId === FILE_INBOX_ID || !m.adapterId
          ? runtime.inbox
          : undefined);
        const boundWorktrees = work
          ? work.worktrees.list({ sessionId: m.id }).filter((wt) => {
              if (wt.status === "archived" || !wt.boundWorkId) return false;
              const bw = runtime.store.records<Work>("work").get(wt.boundWorkId);
              return Boolean(bw && bw.roomId === room.id && work.canReadWork(session.id, bw));
            }).map((wt) => ({
              id: wt.id,
              branch: wt.branch,
              status: wt.status,
              boundWorkId: wt.boundWorkId,
              ...(wt.boundStepId ? { boundStepId: wt.boundStepId } : {}),
            }))
          : [];
        return {
          alias: m.alias, name: m.displayName, provider: m.provider, host: m.host,
          execution: runtime.bus.runtime.get(m.id)?.execution ?? "unknown",
          communicationEnabled: m.communicationEnabled, writable: Boolean(runtime.bus.runtime.get(m.id)?.writable),
          ...(adapter ? { capabilities: adapter.capabilities } : {}),
          ...(boundWorktrees.length ? { boundWorktrees } : {}),
          ...(m.nativeResume?.enabled ? { nativeInlineOnly: true } : {}),
          ...work?.assignmentHints(room.id, session.id, m.id), isYou: m.id === session.id,
        };
      }),
      collaboration: policyDocumentBody(runtime.bus.getPolicyDocument("room", room.id)?.markdown ?? ""),
    };
  });
  return { you: { alias: session.alias, name: session.displayName }, rooms };
}, false);

route("POST", "/api/agent/:session/inbox", ({ runtime, params, body, req }) => {
  const session = sessionOrThrow(runtime, params[0]!);
  const turnId = req.headers["x-keelbay-turn"];
  const turnScope = typeof turnId === "string" ? runtime.bindings.turnScope(turnId) : undefined;
  const limit = Math.min(Math.max(Number(body.limit ?? 10), 1), 50);
  const unread = runtime.bus.unreadDeliveries(session.id).filter(({ delivery, message }) =>
    (!turnScope || message.conversationId === turnScope.roomId) &&
    runtime.modules.canReadMessage(session.id, message) &&
    runtime.modules.admit(message, delivery),
  );
  const items = runtime.store.command(runtime.bus, () => unread.slice(
    0,
    limit,
  ).map(({ delivery, message, snapshot }) => {
    const sender = message.senderId === "user"
      ? "you (the user)"
      : runtime.bus.sessions.get(runtime.bus.participants.get(message.senderId)?.sessionId ?? "")?.alias ?? message.senderId;
    requireThat(
      snapshot && snapshot.hash === delivery.compiledContextHash && fnv1a(snapshot.query) === snapshot.hash,
      "delivery_content_unavailable",
      409,
    );
    if (body.acknowledge !== false)
      runtime.bus.acknowledgeDelivery({ deliveryId: delivery.id, sessionId: session.id });
    return {
      deliveryId: delivery.id,
      messageId: message.id,
      traceId: message.traceId,
      conversationId: message.conversationId,
      from: sender,
      receivedAt: message.createdAt,
      content: snapshot.query,
    };
  }));
  return { items, remaining: unread.length - items.length };
}, false);

route("POST", "/api/agent/:session/send", async ({ runtime, params, body, req }) => {
  const session = sessionOrThrow(runtime, params[0]!);
  const me = participantOf(runtime, session.id);
  const text = requireString(body.text, "text");
  const turnId = req.headers["x-keelbay-turn"];
  const turn = typeof turnId === "string" ? nativeTurn(runtime, session, turnId) : undefined;
  if (turnId !== undefined && !turn) throw new HttpError(409, "turn_expired");
  const replyTo = body.replyToMessageId
    ? runtime.bus.getMessage(String(body.replyToMessageId))
    : turn && !body.roomId ? runtime.bus.getMessage(turn.messageId) : undefined;
  if (replyTo && !runtime.modules.canReadMessage(session.id, replyTo))
    throw new HttpError(404, "message not found");
  if (replyTo && body.roomId && body.roomId !== replyTo.conversationId)
    throw new HttpError(400, "reply_room_mismatch");
  const actionKey = body.idempotencyKey ?? randomUUID();
  if (typeof actionKey !== "string" || !actionKey.trim() || actionKey.length > 96)
    throw new HttpError(400, "invalid_action_key");
  const actionId = createHash("sha256").update(JSON.stringify([
    session.id,
    session.bindingEpoch ?? 1,
    actionKey,
  ])).digest("hex");
  if (body.replyToMessageId && !replyTo) throw new HttpError(404, `message not found: ${body.replyToMessageId}`);

  const rooms = runtime.bus.activeRoomsForSession(session.id);
  const direct = runtime.bus.conversations.get(`dm_${session.id}`);
  const conversationId = String(body.roomId ?? replyTo?.conversationId ?? "");
  const room = conversationId ? rooms.find((r) => r.id === conversationId) : rooms.length === 1 ? rooms[0] : undefined;
  const conversation = room ?? (conversationId && direct?.id === conversationId
    ? direct
    : undefined) ?? (!conversationId && !rooms.length && direct
    ? direct
    : undefined);
  if (!conversation) {
    throw new HttpError(400, rooms.length
      ? `you are in ${rooms.length} rooms; pass roomId (${rooms.map((r) => r.id).join(", ")})`
      : conversationId ? `you are not an active member of ${conversationId}` : "you are not in any room");
  }
  const turnScope = typeof turnId === "string" && runtime.bindings.turnScope(turnId);
  if (turnScope)
    requireThat(turnScope.roomId === conversation.id && !body.artifactIds?.length, "purpose_denied", 403);
  if (conversation.kind === "room")
    requireThat(
      runtime.modules.member(conversation.id, session.id)?.permissions.includes("write"),
      "purpose_denied",
      403,
    );
  const artifactIds: string[] = Array.isArray(body.artifactIds) ? body.artifactIds.map(String) : [];
  const attachmentOrigins = artifactIds.flatMap((id) => {
    const p = runtime.modules.artifactAccess(session.id, id, conversation.id);
    requireThat(p, "unavailable", 404);
    return p;
  });
  const members = runtime.bus.memberships.filter((m) => m.conversationId === conversation.id &&
    !m.leftAt).map((m) => runtime.bus.participants.get(m.participantId)).filter((p): p is NonNullable<typeof p> => Boolean(p?.sessionId));
  const byAlias = new Map(members.map((p) => [runtime.bus.sessions.get(p.sessionId!)!.alias, p.id]));
  if (body.notify !== undefined && body.notify !== "addressed" && typeof body.notify !== "boolean")
    throw new HttpError(400, "invalid_notify");
  const summary = body.notify === false;
  if (summary && Array.isArray(body.to) && body.to.length) throw new HttpError(400, "conflicting_recipients");
  const wanted = new Set<string>(Array.isArray(body.to)
    ? body.to.map((a: unknown) => String(a).replace(/^@/, ""))
    : []);
  if (!summary) for (const { alias } of roomMentions(text)) wanted.add(alias);
  const unknown = [...wanted].filter((a) => !byAlias.has(a));
  if (unknown.length && Array.isArray(body.to) && body.to.length)
    throw new HttpError(400, `unknown or non-member alias: ${unknown.join(", ")}. members: ${[...byAlias.keys()].join(", ")}`);
  const mentionParticipantIds = [...wanted].map((a) => byAlias.get(a)).filter((id): id is string => Boolean(id) &&
    id !== me.id);
  const report = summary
    ? runtime.modules.service<WorkService>("work")?.acceptance.report(session.id, conversation.id, replyTo, turn)
    : undefined;
  const parent = report?.receipt ?? replyTo;
  const noImplicitWake = body.notify === "addressed" && !mentionParticipantIds.length;
  return runtime.bus.send({
    conversationId: conversation.id, senderId: me.id, expectedRecipients: noImplicitWake ? [] : undefined,
    target: summary || conversation.kind === "direct"
      ? { kind: "participant", id: "user" }
      : { kind: "room", id: conversation.id },
    text, artifactIds, sourceVersions: attachmentOrigins, mentionParticipantIds, traceId: parent?.traceId,
    causalParentIds: parent ? [parent.id] : [], source: "agent", acceptanceRef: report?.ref, turnRunId: turn?.id,
    approvalBlocked: turn && runtime.bus.getMessage(turn.messageId)?.conversationId === conversation.id
      ? turn.approvalBlocked
      : undefined,
    idempotencyKey: "agent_" + actionId,
  }).catch((error) => {
    if (noImplicitWake && error instanceof RecipientsChanged) {
      throw new HttpError(409, "notify_required: Nothing was posted. Repeat keelbay_send with notify=false for a final answer or notify=true to wake the coordinator.");
    }
    throw error;
  });
}, false);

route("POST", "/api/agent/:session/artifacts/get", ({ runtime, params, body, req }) => {
  const session = sessionOrThrow(runtime, params[0]!);
  const artifactId = requireString(body.artifactId, "artifactId");
  const artifact = runtime.bus.artifacts.get(artifactId);
  const turnId = req.headers["x-keelbay-turn"];
  const turnScope = typeof turnId === "string" ? runtime.bindings.turnScope(turnId) : undefined;
  // W11-DEFECT-02 + W12-DEFECT-03: Enforce `turnScope.roomId` destination confinement fail-closed
  // while preserving `404 unavailable` parity for non-members (eliminates cross-room existence oracle).
  const crossRoom = Boolean(turnScope && artifact?.conversationId && artifact.conversationId !== turnScope.roomId);
  const parents = crossRoom ? undefined : runtime.modules.artifactAccess(session.id, artifactId, turnScope?.roomId);
  if (turnScope && artifact && !parents && runtime.modules.artifactAccess(session.id, artifactId)) {
    throw new HttpError(403, "purpose_denied");
  }
  requireThat(artifact && parents, "unavailable", 404);
  const bytes = readArtifact(runtime, artifact);
  const meta = {
    artifactId: artifact.id,
    name: artifact.originalName,
    mime: artifact.mime,
    byteSize: artifact.byteSize,
    hash: artifact.hash,
    version: artifact.version,
  };
  const wantPath = body.writeTo != null && String(body.writeTo).trim() !== "";
  if (wantPath || artifact.byteSize > INLINE_ARTIFACT_BYTES) {
    runtime.modules.inherit(session.id, parents, "materialize");
    const path = materialize(runtime, session, artifact, bytes, wantPath ? String(body.writeTo) : undefined);
    runtime.modules.recordReads(session.id, [artifactRange(artifact, "materialize")]);
    return { ...meta, path };
  }
  runtime.modules.recordReads(session.id, [{ ...artifactRange(artifact, "artifact_get"), parents }]);
  return { ...meta, contentBase64: bytes.toString("base64") };
}, false);

route("POST", "/api/agent/:session/artifacts/put", ({ runtime, params, body, req }) => {
  const session = sessionOrThrow(runtime, params[0]!);
  const turnId = req.headers["x-keelbay-turn"];
  const turnScope = typeof turnId === "string" ? runtime.bindings.turnScope(turnId) : undefined;
  const requestedConversationId = body.conversationId ? String(body.conversationId) : undefined;
  // W11-DEFECT-02 (same-class sweep): Prevent room-pinned turns from uploading artifacts into another room.
  if (turnScope && requestedConversationId && requestedConversationId !== turnScope.roomId) {
    throw new HttpError(403, "purpose_denied");
  }
  const local = typeof body.path === "string" && body.path.trim() ? body.path : undefined;
  const content = local
    ? readWorkspaceFile(runtime, session, local)
    : Buffer.from(requireString(body.contentBase64, "contentBase64"), "base64");
  const name = requireString(body.name ?? (local && basename(local)), "name");
  const artifact = storeArtifact(
    runtime,
    {
      content,
      name,
      mime: String(body.mime || guessMime(name)),
      sender: session,
      conversationId: requestedConversationId ?? turnScope?.roomId,
    },
  );
  return {
    artifactId: artifact.id,
    name: artifact.originalName,
    byteSize: artifact.byteSize,
    hash: artifact.hash,
    version: artifact.version,
  };
}, false);

route("POST", "/api/agent/:session/status", async ({ runtime, params, body }) => {
  const session = sessionOrThrow(runtime, params[0]!);
  requireThat(usesFileInbox(session), "host_controls_execution", 403);
  const execution = String(body.execution ?? "");
  if (!["idle", "running", "waiting_human"].includes(execution))
    throw new HttpError(400, "execution must be idle | running | waiting_human");
  const deliveries = await runtime.bus.reportExecution(session.id, execution as "idle" | "running" | "waiting_human");
  return {
    deliveries: deliveries.filter((d) => d.recipientSessionId === session.id &&
      (d.bindingEpoch ?? 1) === (session.bindingEpoch ?? 1)),
    execution,
  };
});
