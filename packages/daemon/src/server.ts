import { PolicyChanged, RecipientsChanged } from "@keelbay/core";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  bootstrapIntelligence,
  isIntelligenceDisabled,
  probeLocalCapabilities,
  type LocalProbeResult,
} from "./bootstrap.js";
import { cors, HttpError, LOCAL_HOST, LOCAL_ORIGIN, RawBody, readJson, send, sendRaw } from "./http.js";
import { Rejected, requireThat } from "./modules/host.js";
import { createRuntime, retireStudioDemo, seedDemoRoom, type DaemonRuntime, type RuntimeOptions } from "./runtime.js";
import { healSessionAliases, readerCatalog, readerTools, routes } from "./server-routes.js";
import { isCanonicalEventCursor, parseEventCursor, streamEvents, type SseLimits } from "./server-sse.js";
import type { WebAssets } from "./web.js";

const DEFAULT_PORT = 8787;
const TICK_MS = 5000;

export async function startServer(
  port = DEFAULT_PORT,
  options: Pick<RuntimeOptions, "native" | "modules" | "plugins" | "semantic" | "intelligenceDisabled"> & {
    seedDemo?: boolean;
    web?: WebAssets;
    autoIntelligence?: boolean;
    authorizeOutboundModels?: boolean;
    sseCongestionTimeoutMs?: number;
    sseLane1MaxPendingEvents?: number;
    sseLane1MaxBufferBytes?: number;
    sseHeartbeatIntervalMs?: number;
    sseMaxCatchupEvents?: number;
  } = {},
) {
  const {
    web, autoIntelligence, authorizeOutboundModels,
    sseCongestionTimeoutMs, sseLane1MaxPendingEvents, sseLane1MaxBufferBytes, sseHeartbeatIntervalMs,
    sseMaxCatchupEvents,
    ...runtimeOptions
  } = options;
  const sseLimits: SseLimits = {
    congestionTimeoutMs: sseCongestionTimeoutMs,
    lane1MaxPendingEvents: sseLane1MaxPendingEvents,
    lane1MaxBufferBytes: sseLane1MaxBufferBytes,
    heartbeatIntervalMs: sseHeartbeatIntervalMs,
    maxCatchupEvents: sseMaxCatchupEvents,
  };
  const disabled = options.intelligenceDisabled ?? isIntelligenceDisabled([], process.env);
  if (disabled) {
    runtimeOptions.intelligenceDisabled = true;
    runtimeOptions.semantic = false;
  }
  let probed: LocalProbeResult | undefined;
  if (!disabled && autoIntelligence === true) {
    probed = await probeLocalCapabilities();
    if (probed.semantic.ready && runtimeOptions.semantic === undefined) {
      runtimeOptions.semantic = { python: probed.semantic.python, cacheDir: probed.semantic.cacheDir };
    }
  }

  let live: DaemonRuntime | undefined;
  const server = createServer((req, res) => {
    if (!live) return send(res, 503, { error: "starting" });
    void handle(req, res, live, web, sseLimits);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("local_port_unavailable");
  }
  port = address.port;

  let loaded: DaemonRuntime | undefined;
  const shutdown = () => {
    live = undefined;
    try { loaded?.modules.close(); } finally { loaded?.store.close(); }
  };

  try {
    const runtime = createRuntime({
      hydrate: true,
      observeNative: true,
      daemonUrl: `http://127.0.0.1:${port}`,
      ...runtimeOptions,
    });
    loaded = runtime;
    if (probed)
      bootstrapIntelligence(runtime, probed, authorizeOutboundModels ? { authorizeOutboundModels: true } : undefined);
    (runtime.modules.service("learning") as { runtime?: { setAutoDrain?: (enabled: boolean) => void } } | undefined)?.runtime?.setAutoDrain?.(true);
    if (options.seedDemo === true || process.env.KEELBAY_SEED_DEMO === "1") await seedDemoRoom(runtime);
    else await retireStudioDemo(runtime);
    healSessionAliases(runtime);
    runtime.persist();
    live = runtime;

    let ticking = false;
    const timer = setInterval(async () => {
      if (ticking) return;
      ticking = true;
      try {
        if (await runtime.tick() && !runtime.store.isClosed) runtime.persist();
      } catch (error) {
        console.error("[keelbay] background tick failed:", error);
      } finally {
        ticking = false;
      }
    }, TICK_MS);
    timer.unref();
    server.on("close", () => {
      clearInterval(timer);
      shutdown();
    });

    return { server, runtime, port, intelligence: probed };
  } catch (error) {
    server.close();
    shutdown();
    throw error;
  }
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: DaemonRuntime,
  web?: WebAssets,
  sseLimits?: SseLimits,
) {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const method = req.method ?? "GET";
  const origin = req.headers.origin;
  if ((origin !== undefined && !LOCAL_ORIGIN.test(origin)) || !LOCAL_HOST.test(req.headers.host ?? "")) {
    return send(res, 403, { error: "only pages served from this machine may call the Keelbay daemon" });
  }
  if (web && (method === "GET" || method === "HEAD") && !url.pathname.startsWith("/api/")) {
    return web(url.pathname, method === "HEAD", res);
  }
  if (method === "OPTIONS") {
    cors(res);
    res.writeHead(204);
    res.end();
    return;
  }

  res.setHeader("Cache-Control", "no-store");
  if (method === "GET" && url.pathname === "/api/events/stream") {
    const expires = runtime.bindings.validUntil(req);
    if (!expires) {
      return send(res, 401, {
        error: "owner_required",
        ...(runtime.bindings.browserRevoked ? { revoked: true } : {}),
      });
    }
    const rawSince = url.searchParams.get("since");
    const rawLastId = req.headers["last-event-id"];
    const since = Math.max(parseEventCursor(rawSince), parseEventCursor(rawLastId));
    const explicitCursor = isCanonicalEventCursor(rawSince) || isCanonicalEventCursor(rawLastId);
    return streamEvents(req, res, runtime, since, expires, sseLimits, explicitCursor);
  }

  const match = routes.filter((r) => r.method === method).map((r) => ({
    r,
    m: r.pattern.exec(url.pathname),
  })).find((x) => x.m);
  if (!match?.m) return send(res, 404, { error: `not found: ${method} ${url.pathname}` });

  try {
    const body = method === "POST" ||
      (method === "DELETE" && String(req.headers["content-type"] ?? "").includes("application/json"))
      ? await readJson(req) : {};
    const params = match.m.slice(1).map(decodeURIComponent);
    const actor = url.pathname.startsWith("/api/agent/") ? params[0] : undefined;
    const reader = actor === undefined ? undefined : runtime.bindings.reader(actor, req.headers.authorization);

    if (actor !== undefined) {
      const turn = req.headers["x-keelbay-turn"];
      if (reader) {
        requireThat(turn === undefined && runtime.modules.has("context"), "purpose_denied", 403);
        if (method === "GET" && url.pathname.endsWith("/tools")) {
          if (url.searchParams.get("watch") === null) return send(res, 200, readerCatalog(runtime, actor));
        } else {
          requireThat(
            method === "POST" && readerTools.has(params[1] ?? "") && url.pathname.includes("/tools/"),
            "purpose_denied",
            403,
          );
        }
      }
      else {
        requireThat(
          !Array.isArray(turn) && runtime.bindings.accepts(actor, req.headers.authorization, turn),
          "identity_required",
          401,
        );
      }
      const scope = typeof turn === "string" && runtime.bindings.turnScope(turn);
      if (scope && !(method === "GET" && url.pathname.endsWith("/tools"))) {
        const name = url.pathname.includes("/tools/") ? params[1]
          : url.pathname.endsWith("/room") ? "keelbay_room"
          : url.pathname.endsWith("/send") ? "keelbay_send"
          : url.pathname.endsWith("/artifacts/get") ? "keelbay_artifact_get"
          : url.pathname.endsWith("/artifacts/put") ? "keelbay_artifact_put" : undefined;
        requireThat(
          (!scope.inlineOnly || scope.connected) && name && scope.tools().includes(name),
          "purpose_denied",
          403,
        );
      }
      if (typeof turn === "string" && params[1] === "keelbay_work_submit") {
        const assignment = runtime.bindings.assignment(turn);
        requireThat(assignment && assignment === body.attemptId, "turn_assignment_required", 403);
      }
      if (!/^\/api\/agent\/[^/]+\/tools(?:\/|$)/.test(url.pathname))
        runtime.modules.requireAccess(actor, "communication");
    }
    else if (
      !(method === "GET" &&
        ["/api/health", "/api/modules", "/api/pair/catalog", "/api/owner/status"].includes(url.pathname)) &&
      !["/api/owner/connect", "/api/pair/request", "/api/pair/claim"].includes(url.pathname)
    ) {
      requireThat(runtime.bindings.validUntil(req), "owner_required", req.headers.authorization ? 403 : 401);
      if (/\/(send|preview|direct|revise|queue|retry-uncertain|ready|confirm-binding)$/.test(url.pathname) ||
        url.pathname === "/api/studio-demo/ensure") {
        runtime.modules.requireAccess("user", "communication");
      }
    }

    if (method === "POST" && url.pathname !== "/api/snapshot" && url.pathname !== "/api/aside/ask" &&
      url.pathname !== "/api/owner/connect" &&
      !url.pathname.includes("/tools/") &&
      !url.pathname.startsWith("/api/pair/")) {
      runtime.modules.foreground();
    }
    const result = await match.r.handler({ runtime, params, body, url, req, res, reader });
    if (match.r.mutates) runtime.persist();
    if (res.destroyed) return;
    if (result instanceof RawBody) return sendRaw(res, result);
    return send(res, 200, result ?? { ok: true });
  } catch (error) {
    if (res.destroyed || res.writableEnded) return;
    if (error && typeof error === "object" && "path" in error)
      return send(res, 400, { error: "local_file_unavailable" });
    const status = error instanceof HttpError || error instanceof Rejected ? error.status
      : error instanceof RecipientsChanged || error instanceof PolicyChanged ? 409 : 400;
    const message = error instanceof Error ? error.message : String(error);
    return send(res, status, {
      error: message,
      ...(status === 401 && message === "owner_required" && runtime.bindings.browserRevoked ? { revoked: true } : {}),
    });
  }
}
