import { ui, type ContextTab } from "./state.js";

const VALID_VIEWS = new Set(["delivery", "room", "chat", "flow"] as const);
const VALID_CONTEXT_TABS = new Set<ContextTab>(["history", "grants", "projects", "pair", "learning", "agents", "plugins"]);

export type AppRoute =
  | { kind: "workspace"; projectId: string }
  | { kind: "context"; tab: ContextTab; projectId: string }
  | {
      kind: "room";
      roomId: string;
      view: "delivery" | "room" | "chat" | "flow";
      workId?: string;
      worktreeId?: string;
      readerTab?: string;
      workMode?: "detail" | "create" | "access";
    }
  | {
      kind: "session";
      sessionId: string;
      chatSource: "keelbay" | "native";
      readerTab?: string;
    };

let applyingPopState = false;
let initialRoutePending: AppRoute | null | undefined;
let popHandler: ((route: AppRoute) => void) | undefined;
let bound = false;

export function parseRoute(search = window.location.search): AppRoute | null {
  const params = new URLSearchParams(search);
  const ctx = params.get("context");
  if (ctx !== null) {
    const tab = VALID_CONTEXT_TABS.has(ctx as ContextTab) ? (ctx as ContextTab) : "history";
    return { kind: "context", tab, projectId: params.get("project") ?? "" };
  }
  const sessionId = params.get("session");
  if (sessionId) {
    const src = params.get("source") === "native" ? "native" : "keelbay";
    const readerTab = params.get("reader") || undefined;
    return { kind: "session", sessionId, chatSource: src, ...(readerTab ? { readerTab } : {}) };
  }
  const roomId = params.get("room");
  if (roomId) {
    const rawView = params.get("view") ?? "";
    const view = VALID_VIEWS.has(rawView as "delivery" | "room" | "chat" | "flow")
      ? (rawView as "delivery" | "room" | "chat" | "flow")
      : "delivery";
    const workId = params.get("work") || undefined;
    const worktreeId = params.get("wt") || undefined;
    const readerTab = params.get("reader") || undefined;
    const rawMode = params.get("panel");
    const workMode = rawMode === "create" || rawMode === "access" ? rawMode : undefined;
    return {
      kind: "room",
      roomId,
      view,
      ...(workId ? { workId } : {}),
      ...(worktreeId ? { worktreeId } : {}),
      ...(readerTab ? { readerTab } : {}),
      ...(workMode ? { workMode } : {}),
    };
  }
  const projectId = params.get("project");
  if (projectId !== null || params.get("home") === "1") {
    return { kind: "workspace", projectId: projectId ?? "" };
  }
  return null;
}

export function buildRouteUrl(route: AppRoute): string {
  const params = new URLSearchParams();
  if (route.kind === "workspace") {
    if (route.projectId) params.set("project", route.projectId);
    else params.set("home", "1");
  } else if (route.kind === "context") {
    params.set("context", route.tab);
    if (route.projectId) params.set("project", route.projectId);
  } else if (route.kind === "session") {
    params.set("session", route.sessionId);
    if (route.chatSource === "native") params.set("source", "native");
    if (route.readerTab) params.set("reader", route.readerTab);
  } else {
    params.set("room", route.roomId);
    params.set("view", route.view);
    if (route.view === "delivery") {
      if (route.workId) params.set("work", route.workId);
      if (route.worktreeId) params.set("wt", route.worktreeId);
      if (route.workMode && route.workMode !== "detail") params.set("panel", route.workMode);
    }
    if (route.readerTab) params.set("reader", route.readerTab);
  }
  const qs = params.toString();
  return qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
}

export function routeFromCurrentState(): AppRoute {
  if (ui.selection.kind === "context") {
    return { kind: "context", tab: ui.contextTab, projectId: ui.contextProject };
  }
  if (ui.selection.kind === "workspace") {
    return { kind: "workspace", projectId: ui.selection.id };
  }
  if (ui.selection.kind === "session") {
    return {
      kind: "session",
      sessionId: ui.selection.id,
      chatSource: ui.chatSource,
      ...(ui.activeReaderTab ? { readerTab: ui.activeReaderTab } : {}),
    };
  }
  return {
    kind: "room",
    roomId: ui.roomId,
    view: ui.view,
    ...(ui.view === "delivery" && ui.selectedWorkId ? { workId: ui.selectedWorkId } : {}),
    ...(ui.view === "delivery" && ui.selectedWorktreeId ? { worktreeId: ui.selectedWorktreeId } : {}),
    ...(ui.activeReaderTab ? { readerTab: ui.activeReaderTab } : {}),
  };
}

/** Sync the browser URL via History API (`DTS-P-UX-14`) without pushing duplicate consecutive entries.
 * Pass `{ force: true }` when fail-closed scrubbing an invalid/revoked deep link during `applyRoute` (`D2V2-05`). */
export function syncUrlFromState(mode: "push" | "replace" = "push", opts?: { force?: boolean }) {
  if ((applyingPopState && !opts?.force) || !ui.connected) return;
  const route = routeFromCurrentState();
  if (route.kind === "room" && !route.roomId) return;
  const next = buildRouteUrl(route);
  const current = window.location.pathname + window.location.search;
  if (next === current) return;
  try {
    if (mode === "replace") history.replaceState(route, "", next);
    else history.pushState(route, "", next);
  } catch {
    // Ignore history write restrictions in sandboxed environments
  }
}

/** Scrub any room/work/session/project query parameters on owner session revocation (`D2V2-04`). */
export function clearRouteOnRevocation() {
  initialRoutePending = null;
  try {
    if (window.location.search) {
      history.replaceState(null, "", window.location.pathname);
    }
  } catch {
    // Ignore history write restrictions in sandboxed environments
  }
}

export function captureInitialRoute() {
  if (initialRoutePending === undefined) {
    initialRoutePending = parseRoute(window.location.search);
  }
  return initialRoutePending;
}

export function peekInitialRoute(): AppRoute | null {
  return captureInitialRoute();
}

export function consumeInitialRoute(): AppRoute | null {
  const r = captureInitialRoute();
  initialRoutePending = null;
  return r;
}

export function withSuppressedRoutePush(fn: () => void) {
  const prev = applyingPopState;
  applyingPopState = true;
  try {
    fn();
  } finally {
    applyingPopState = prev;
  }
}

export function bindRouter(onPopState: (route: AppRoute) => void) {
  popHandler = onPopState;
  captureInitialRoute();
  if (bound) return;
  bound = true;
  window.addEventListener("popstate", () => {
    if (!ui.connected || !ui.model || !popHandler) return;
    const parsed = parseRoute(window.location.search) ?? { kind: "workspace", projectId: "" };
    withSuppressedRoutePush(() => popHandler!(parsed));
  });
}
