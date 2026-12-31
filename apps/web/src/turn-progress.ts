import type {
  TurnProgressDeltaFrame,
  TurnProgressDoneFrame,
  TurnProgressPlanItem,
  TurnProgressSnapshotFrame,
  TurnProgressStage,
  TurnProgressTool,
  TurnProgressView,
} from "./api.js";
import { formatBytes, senderName } from "./format.js";
import { language } from "./locale.js";
import { $, directConversationId, room, session, ui } from "./state.js";

function belongsToDirectSession(sessionId: string, conversationId?: string): boolean {
  // Fail-closed: unscoped progress without a conversationId is never injected into a direct chat.
  if (!conversationId) return false;
  const directId = directConversationId(sessionId);
  if (directId) return conversationId === directId;
  return conversationId === "dm_" + sessionId;
}

type ClientTurnProgress = {
  sessionId: string;
  conversationId?: string;
  messageId?: string;
  turnRunId: string;
  attemptId: string;
  bindingEpoch: number;
  lastSeq: number;
  stage: TurnProgressStage;
  deliveryConfirmed: boolean;
  startedAt: number;
  updatedAt: number;
  elapsedMs: number;
  /** Local monotonic wall-clock anchor (`Date.now() - elapsedMs`) for smooth 1s silent-wait ticking without clock skew. */
  clockAnchorMs: number;
  text: string;
  textBytes: number;
  truncated: boolean;
  omittedBytes: number;
  tools: TurnProgressTool[];
  hostPlan?: { items: TurnProgressPlanItem[]; ephemeral: true };
  detail?: string;
};

type ProgressDensity = "full" | "compact-meta" | "strip";

type CardRefs = {
  turnRunId: string;
  root: HTMLElement;
  head: HTMLElement;
  name: HTMLElement;
  badge: HTMLElement;
  count: HTMLElement;
  updates: HTMLElement;
  toggle: HTMLButtonElement;
  meta: HTMLElement;
  submeta: HTMLElement;
  tools: HTMLElement;
  plan: HTMLElement;
  notice: HTMLElement;
  text: HTMLPreElement;
  stickyBottom: boolean;
  lastViewedSeq: number;
  lastClientHeight: number;
  lastScrollHeight: number;
  resizeObserver?: ResizeObserver;
};

const MAX_REVOKED_TRACKED = 512;
const STICKY_TOLERANCE_PX = 24;
const turns = new Map<string, ClientTurnProgress>();
const revokedRuns = new Set<string>();
const minEpochBySession = new Map<string, number>();
const cards = new Map<string, CardRefs>();
let focusedRunId: string | null = null;
let barUserScrolled = false;
let programmaticBarTarget: number | null = null;
let boundBarHost: HTMLElement | null = null;
let budgetObserver: ResizeObserver | null = null;
let budgetWindowBound = false;
let currentDensity: ProgressDensity = "full";
let naturalDensity: ProgressDensity = "full";
let lastAppliedMaxHeight: number | null = null;
let stripUserExpanded = false;
let submetaUserExpanded = false;
let rafId = 0;
let elapsedTimer = 0;

function formatElapsed(clockAnchorMs: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - clockAnchorMs) / 1000));
  return `${seconds}s`;
}

function tickElapsedLabels() {
  if (cards.size === 0 || (typeof document !== "undefined" && document.hidden)) {
    syncElapsedTicker();
    return;
  }
  for (const [runId, ref] of cards) {
    const turn = turns.get(runId);
    if (!turn) continue;
    const label = formatElapsed(turn.clockAnchorMs);
    if (ref.meta.textContent !== label) ref.meta.textContent = label;
  }
}

/** Conditional 1s ticker: runs ONLY while at least one live card is visible; zero idle CPU when empty or hidden. */
function syncElapsedTicker() {
  const shouldRun = cards.size > 0 && (typeof document === "undefined" || !document.hidden);
  if (shouldRun) {
    if (!elapsedTimer) elapsedTimer = window.setInterval(tickElapsedLabels, 1000);
  } else if (elapsedTimer) {
    window.clearInterval(elapsedTimer);
    elapsedTimer = 0;
  }
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && cards.size > 0) tickElapsedLabels();
    syncElapsedTicker();
  });
}

function rememberRevoked(turnRunId: string) {
  revokedRuns.add(turnRunId);
  while (revokedRuns.size > MAX_REVOKED_TRACKED) {
    const oldest = revokedRuns.values().next().value;
    if (oldest === undefined) break;
    revokedRuns.delete(oldest);
  }
}

function schedulePatch() {
  if (rafId) return;
  if (typeof document !== "undefined" && document.hidden) {
    renderTurnProgress();
    return;
  }
  rafId = window.requestAnimationFrame(() => {
    rafId = 0;
    renderTurnProgress();
  });
}

function flushPatchNow() {
  if (rafId) {
    window.cancelAnimationFrame(rafId);
    rafId = 0;
  }
  renderTurnProgress();
}

function toClientState(view: TurnProgressView): ClientTurnProgress {
  return {
    sessionId: view.sessionId,
    conversationId: view.conversationId,
    messageId: view.messageId,
    turnRunId: view.turnRunId,
    attemptId: view.attemptId,
    bindingEpoch: view.bindingEpoch,
    lastSeq: view.seq,
    stage: view.stage,
    deliveryConfirmed: view.deliveryConfirmed,
    startedAt: view.startedAt,
    updatedAt: view.updatedAt,
    elapsedMs: view.elapsedMs,
    clockAnchorMs: Date.now() - Math.max(0, view.elapsedMs),
    text: view.text,
    textBytes: view.textBytes,
    truncated: view.truncated,
    omittedBytes: view.omittedBytes,
    tools: view.tools,
    hostPlan: view.hostPlan,
    detail: view.detail,
  };
}

/** Reconcile active turns after SSE connect, reconnect, or drain recovery (zero duplicate text). */
export function applyProgressSnapshot(frame: TurnProgressSnapshotFrame) {
  const activeIds = new Set<string>();
  let removedAny = false;
  for (const incoming of frame.turns) {
    if (revokedRuns.has(incoming.turnRunId)) continue;
    const minEpoch = minEpochBySession.get(incoming.sessionId) ?? 1;
    if (incoming.bindingEpoch < minEpoch) continue;
    activeIds.add(incoming.turnRunId);
    const local = turns.get(incoming.turnRunId);
    if (local) {
      if (
        incoming.bindingEpoch < local.bindingEpoch ||
        (incoming.bindingEpoch === local.bindingEpoch && incoming.seq <= local.lastSeq)
      ) {
        continue;
      }
    } else {
      // Drop superseded lower-epoch turns for the same session.
      for (const [key, other] of [...turns]) {
        if (other.sessionId === incoming.sessionId && other.bindingEpoch < incoming.bindingEpoch) {
          turns.delete(key);
          removedAny = true;
        }
      }
    }
    turns.set(incoming.turnRunId, toClientState(incoming));
  }
  for (const key of [...turns.keys()]) {
    if (!activeIds.has(key)) {
      turns.delete(key);
      removedAny = true;
    }
  }
  if (removedAny) flushPatchNow();
  else schedulePatch();
}

/** Apply a coalesced Lane 2 delta strictly in monotonic (bindingEpoch, seq) order. */
export function applyProgressDelta(frame: TurnProgressDeltaFrame) {
  if (revokedRuns.has(frame.turnRunId)) return;
  const minEpoch = minEpochBySession.get(frame.sessionId) ?? 1;
  if (frame.bindingEpoch < minEpoch) return;

  const existing = turns.get(frame.turnRunId);
  if (existing) {
    if (
      frame.bindingEpoch < existing.bindingEpoch ||
      (frame.bindingEpoch === existing.bindingEpoch && frame.seq <= existing.lastSeq)
    ) {
      return;
    }
    if (frame.textReset) {
      existing.text = frame.text ?? "";
    } else if (frame.textDelta) {
      // Double insurance alongside server published-watermark snapshots: only append an
      // incremental textDelta when its baseSeq sits at or after our local watermark.
      if (frame.baseSeq >= existing.lastSeq) {
        existing.text += frame.textDelta;
      }
    }
    existing.lastSeq = frame.seq;
    existing.stage = frame.stage;
    if (frame.deliveryConfirmed) existing.deliveryConfirmed = true;
    existing.updatedAt = frame.updatedAt;
    existing.elapsedMs = frame.elapsedMs;
    const frameAnchor = Date.now() - Math.max(0, frame.elapsedMs);
    // Keep anchor monotonic (never jump backwards due to jitter) while tracking true elapsed progression.
    existing.clockAnchorMs = Math.min(existing.clockAnchorMs, frameAnchor);
    if (frame.textBytes !== undefined) existing.textBytes = frame.textBytes;
    existing.truncated = frame.truncated;
    existing.omittedBytes = frame.omittedBytes;
    if (frame.tools !== undefined) existing.tools = frame.tools;
    if (frame.hostPlan !== undefined) existing.hostPlan = frame.hostPlan;
    if (frame.detail !== undefined) existing.detail = frame.detail;
    if (frame.conversationId && !existing.conversationId) existing.conversationId = frame.conversationId;
    if (frame.messageId && !existing.messageId) existing.messageId = frame.messageId;
  } else {
    for (const [key, other] of [...turns]) {
      if (other.sessionId === frame.sessionId) {
        if (frame.bindingEpoch < other.bindingEpoch) return;
        if (other.bindingEpoch < frame.bindingEpoch) turns.delete(key);
      }
    }
    turns.set(frame.turnRunId, {
      sessionId: frame.sessionId,
      conversationId: frame.conversationId,
      messageId: frame.messageId,
      turnRunId: frame.turnRunId,
      attemptId: frame.attemptId,
      bindingEpoch: frame.bindingEpoch,
      lastSeq: frame.seq,
      stage: frame.stage,
      deliveryConfirmed: frame.deliveryConfirmed,
      startedAt: frame.startedAt,
      updatedAt: frame.updatedAt,
      elapsedMs: frame.elapsedMs,
      clockAnchorMs: Date.now() - Math.max(0, frame.elapsedMs),
      text: frame.textReset ? (frame.text ?? "") : (frame.textDelta ?? ""),
      textBytes: frame.textBytes,
      truncated: frame.truncated,
      omittedBytes: frame.omittedBytes,
      tools: frame.tools ?? [],
      hostPlan: frame.hostPlan,
      detail: frame.detail,
    });
  }
  schedulePatch();
}

/** Synchronously wipe transient state and DOM upon completion, interruption, or revocation. */
export function applyProgressDone(frame: TurnProgressDoneFrame) {
  const isRevocation =
    frame.reason === "revoked" || frame.reason === "uncertain_delivery" || frame.reason === "interrupted";
  if (isRevocation) {
    rememberRevoked(frame.turnRunId);
    const prevMin = minEpochBySession.get(frame.sessionId) ?? 1;
    const nextMin = Math.max(frame.bindingEpoch, frame.minBindingEpoch ?? 1);
    if (nextMin > prevMin) minEpochBySession.set(frame.sessionId, nextMin);
  }
  const existing = turns.get(frame.turnRunId);
  if (existing) {
    existing.text = "";
    existing.tools = [];
    existing.hostPlan = undefined;
    turns.delete(frame.turnRunId);
  }
  // Single-turn done frames ONLY clear exact `turnRunId` plus strictly older epochs.
  // Only explicit session-wide revocations (`scope === "session"`) or a raised `minBindingEpoch`
  // clear other active turns on the same session (preventing cross-room/DM collateral clears).
  if (isRevocation) {
    const clearSameEpoch = frame.scope === "session";
    const minEpoch = frame.minBindingEpoch;
    for (const [key, other] of [...turns]) {
      if (other.sessionId !== frame.sessionId) continue;
      const olderEpoch =
        other.bindingEpoch < frame.bindingEpoch ||
        (minEpoch !== undefined && other.bindingEpoch < minEpoch);
      const sessionWideMatch = clearSameEpoch && other.bindingEpoch <= frame.bindingEpoch;
      if (olderEpoch || sessionWideMatch) {
        other.text = "";
        other.tools = [];
        other.hostPlan = undefined;
        turns.delete(key);
      }
    }
  }
  flushPatchNow();
}

function disposeCard(ref: CardRefs) {
  ref.resizeObserver?.disconnect();
  ref.resizeObserver = undefined;
  ref.root.remove();
}

const progressListeners = new Set<(active: readonly TurnProgressSummary[]) => void>();
export type TurnProgressSummary = {
  turnRunId: string;
  sessionId: string;
  conversationId?: string;
  stage: TurnProgressStage;
  deliveryConfirmed: boolean;
  elapsedSec: number;
  toolCount: number;
  textBytes: number;
};

export function onTurnProgressSummary(listener: (active: readonly TurnProgressSummary[]) => void): () => void {
  progressListeners.add(listener);
  return () => progressListeners.delete(listener);
}

export function getActiveTurnSummaries(): TurnProgressSummary[] {
  const out: TurnProgressSummary[] = [];
  const now = Date.now();
  for (const t of turns.values()) {
    if ((t.stage as string) === "completed" || (t.stage as string) === "failed" || (t.stage as string) === "cancelled") {
      continue;
    }
    out.push({
      turnRunId: t.turnRunId,
      sessionId: t.sessionId,
      conversationId: t.conversationId,
      stage: t.stage,
      deliveryConfirmed: t.deliveryConfirmed,
      elapsedSec: Math.max(0, Math.floor((now - t.clockAnchorMs) / 1000)),
      toolCount: t.tools.length,
      textBytes: t.textBytes,
    });
  }
  return out;
}

/** Single-source active-turn projection scoped to a room so Room summary, Seats in use, and Live turns stay synchronized. */
export function getActiveRoomTurns(roomId: string, active: readonly TurnProgressSummary[] = getActiveTurnSummaries()): TurnProgressSummary[] {
  return active.filter(
    (t) =>
      (t.stage as string) !== "completed" &&
      (t.stage as string) !== "failed" &&
      (t.stage as string) !== "cancelled" &&
      (!roomId || !t.conversationId || t.conversationId === roomId),
  );
}

export function getActiveRoomSessionIds(roomId: string, active?: readonly TurnProgressSummary[]): Set<string> {
  return new Set(getActiveRoomTurns(roomId, active).map((t) => t.sessionId));
}

function notifyProgressListeners() {
  if (!progressListeners.size) return;
  const list = getActiveTurnSummaries();
  for (const listener of progressListeners) listener(list);
}

/** Clear all transient progress immediately when going offline or unpairing. */
export function clearAllTurnProgress() {
  if (rafId) {
    window.cancelAnimationFrame(rafId);
    rafId = 0;
  }
  for (const item of turns.values()) {
    item.text = "";
    item.tools = [];
    item.hostPlan = undefined;
  }
  turns.clear();
  for (const ref of cards.values()) disposeCard(ref);
  cards.clear();
  focusedRunId = null;
  barUserScrolled = false;
  programmaticBarTarget = null;
  stripUserExpanded = false;
  submetaUserExpanded = false;
  currentDensity = "full";
  naturalDensity = "full";
  lastAppliedMaxHeight = null;
  syncElapsedTicker();
  const host = $("turnProgressBar");
  if (host) {
    host.replaceChildren();
    host.hidden = true;
    host.style.maxHeight = "";
    delete host.dataset.density;
  }
  notifyProgressListeners();
}

function visibleTurns(): ClientTurnProgress[] {
  if (!ui.model || ui.selection.kind === "workspace" || ui.view !== "chat") return [];
  const active = [...turns.values()];
  if (!active.length) return [];
  if (ui.selection.kind === "session") {
    const id = ui.selection.id;
    return active.filter((t) => {
      const s = session(t.sessionId);
      return (
        t.sessionId === id &&
        (!s || s.bindingEpoch === t.bindingEpoch) &&
        belongsToDirectSession(id, t.conversationId)
      );
    });
  }
  const currentRoom = room();
  return active.filter((t) => {
    const s = session(t.sessionId);
    if (s && s.bindingEpoch !== t.bindingEpoch) return false;
    return Boolean(t.conversationId) && t.conversationId === currentRoom.id;
  });
}

function stageLabel(turn: ClientTurnProgress): string {
  const zh = language() === "zh-CN";
  if (!turn.deliveryConfirmed) {
    return zh ? "等待宿主确认输入" : "Waiting for host to confirm input";
  }
  if (turn.stage === "tool_running") {
    return zh ? "正在执行工具" : "Running tool";
  }
  if (turn.stage === "streaming" || turn.text.length > 0) {
    return zh ? "实时预览（非正式交付）" : "Live preview (transient)";
  }
  return zh ? "宿主运行中（未公开实时细节）" : "Host running (no live details exposed)";
}

function formatPlanStatus(raw: string | undefined, zh: boolean): string {
  if (!raw) return "";
  const normalized = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const zhLabels: Record<string, string> = {
    completed: "已完成",
    done: "已完成",
    in_progress: "进行中",
    running: "进行中",
    pending: "待开始",
    todo: "待开始",
    failed: "失败",
    cancelled: "已取消",
    canceled: "已取消",
  };
  const enLabels: Record<string, string> = {
    completed: "completed",
    done: "completed",
    in_progress: "in progress",
    running: "in progress",
    pending: "pending",
    todo: "pending",
    failed: "failed",
    cancelled: "cancelled",
    canceled: "cancelled",
  };
  if (zh) return zhLabels[normalized] ?? raw.replace(/_/g, " ");
  return enLabels[normalized] ?? raw.replace(/_/g, " ");
}

function outerHeight(el: HTMLElement | null): number {
  if (!el || el.hidden) return 0;
  const r = el.getBoundingClientRect();
  if (r.height <= 0) return 0;
  const st = getComputedStyle(el);
  return r.height + (parseFloat(st.marginTop) || 0) + (parseFloat(st.marginBottom) || 0);
}

/** Acyclic ResizeObserver on workspace shell & composer (never on #turnProgressBar itself) so
 *  attaching/removing files, typing multi-line drafts, or resizing viewports immediately
 *  re-budgets #turnProgressBar while preserving a guaranteed readable #messages floor. */
function bindBudgetObserver(host: HTMLElement) {
  const onBudgetChange = () => {
    const bar = $("turnProgressBar");
    if (!bar || bar.hidden || cards.size === 0) return;
    syncProgressBudget(bar);
  };
  if (!budgetWindowBound && typeof window !== "undefined") {
    budgetWindowBound = true;
    window.addEventListener("resize", onBudgetChange, { passive: true });
  }
  if (typeof ResizeObserver === "undefined") return;
  if (budgetObserver && boundBarHost === host) return;
  budgetObserver?.disconnect();
  budgetObserver = new ResizeObserver(onBudgetChange);
  const main = host.closest(".main-panel") as HTMLElement | null;
  const composer = $("composer");
  if (main) budgetObserver.observe(main);
  if (composer) budgetObserver.observe(composer);
  const ws = main?.querySelector(".workspace-scroll");
  if (ws) {
    for (const sel of [".room-header", ".view-toolbar", "#workAttention", ".chat-bar", "#recordStatus"]) {
      const el = ws.querySelector(sel);
      if (el) budgetObserver.observe(el);
    }
  }
}

function updateDensityControls(focused: CardRefs | undefined) {
  const zh = language() === "zh-CN";
  const otherCount = Math.max(0, cards.size - 1);
  for (const [id, card] of cards) {
    const isFocused = focused !== undefined && id === focused.turnRunId;
    if (!isFocused) {
      card.count.hidden = true;
      card.count.textContent = "";
      card.toggle.hidden = true;
      card.toggle.textContent = "";
      delete card.root.dataset.submetaExpanded;
      continue;
    }
    const showCount = currentDensity === "strip" && otherCount > 0;
    card.count.hidden = !showCount;
    card.count.textContent = showCount ? `+${otherCount}` : "";

    const hasSubmeta = !card.submeta.hidden;
    if (currentDensity === "strip") {
      delete card.root.dataset.submetaExpanded;
      card.toggle.hidden = false;
      card.toggle.textContent = zh ? "展开" : "Expand";
      card.toggle.setAttribute("aria-expanded", "false");
    } else if (naturalDensity === "strip" && stripUserExpanded) {
      delete card.root.dataset.submetaExpanded;
      card.toggle.hidden = false;
      card.toggle.textContent = zh ? "收起" : "Collapse";
      card.toggle.setAttribute("aria-expanded", "true");
    } else if (currentDensity === "compact-meta" && hasSubmeta) {
      card.root.dataset.submetaExpanded = String(submetaUserExpanded);
      card.toggle.hidden = false;
      card.toggle.textContent = submetaUserExpanded
        ? zh
          ? "收起详情"
          : "Hide details"
        : zh
          ? "详情"
          : "Details";
      card.toggle.setAttribute("aria-expanded", String(submetaUserExpanded));
    } else {
      delete card.root.dataset.submetaExpanded;
      card.toggle.hidden = true;
      card.toggle.textContent = "";
      card.toggle.removeAttribute("aria-expanded");
    }
  }
}

function cssNum(style: CSSStyleDeclaration, prop: string, fallback: number): number {
  const parsed = parseFloat(style.getPropertyValue(prop));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function syncProgressBudget(host: HTMLElement) {
  if (host.hidden || cards.size === 0) return;
  const main = host.closest(".main-panel") as HTMLElement | null;
  const focused = focusedRunId ? cards.get(focusedRunId) : undefined;
  if (!main) {
    currentDensity = "full";
    naturalDensity = "full";
    host.dataset.density = "full";
    host.style.maxHeight = "";
    lastAppliedMaxHeight = null;
    updateDensityControls(focused);
    return;
  }

  const mainH = main.clientHeight;
  if (mainH <= 0) return;
  const composerOuterH = outerHeight($("composer"));
  const ws = main.querySelector(".workspace-scroll") as HTMLElement | null;
  let headerChromeH = 0;
  if (ws) {
    for (const sel of [".room-header", ".view-toolbar", "#workAttention", ".chat-bar", "#recordStatus"]) {
      headerChromeH += outerHeight(ws.querySelector(sel) as HTMLElement | null);
    }
  }

  const vh = window.innerHeight || mainH;
  const vw = window.innerWidth || main.clientWidth;
  // Read layout bounds from turn-progress.css custom properties (`pb5-8fb3eaaa` SSOT).
  const hostStyle = getComputedStyle(host);
  const barMinH = cssNum(hostStyle, "--tp-bar-min-h", 94);
  const barMaxH = cssNum(hostStyle, "--tp-bar-max-h", vw <= 640 ? 152 : 232);
  const barDvh = cssNum(hostStyle, "--tp-bar-dvh", 23) / 100;
  const stripH = cssNum(hostStyle, "--tp-strip-h", 36);
  // Reserve a guaranteed readable message viewport floor scaled smoothly to workspace height.
  const reservedMessagesMin = Math.round(Math.max(54, Math.min(200, mainH * 0.19)));
  const ceiling = Math.min(barMaxH, Math.max(barMinH, Math.round(vh * barDvh)));
  const rawFreeForBar = Math.floor(mainH - composerOuterH - headerChromeH - reservedMessagesMin);
  const availForProgress = Math.min(ceiling, rawFreeForBar);

  const hasSiblings = cards.size > 1;
  const hasSubmeta = Boolean(focused && !focused.submeta.hidden);
  // Match the continuous dvh-scaled padding/min-height growth of full cards once above 400px floor.
  const scaleExtra = Math.round(Math.max(0, Math.min(34, (vh - 400) * 0.075)));
  const fullMin = hasSiblings
    ? hasSubmeta
      ? 94 + scaleExtra
      : 74 + Math.round(scaleExtra * 0.7)
    : hasSubmeta
      ? 70 + Math.round(scaleExtra * 0.7)
      : 54 + Math.round(scaleExtra * 0.5);
  const compactMetaMin = hasSiblings ? 74 + Math.round(scaleExtra * 0.4) : 52 + Math.round(scaleExtra * 0.3);

  if (availForProgress >= fullMin) {
    naturalDensity = "full";
    stripUserExpanded = false;
    submetaUserExpanded = false;
  } else if (availForProgress >= compactMetaMin) {
    naturalDensity = "compact-meta";
    stripUserExpanded = false;
  } else {
    naturalDensity = "strip";
  }

  let nextDensity: ProgressDensity = naturalDensity;
  let nextMaxHeight: number;
  const expandedFromStrip = naturalDensity === "strip" && stripUserExpanded;
  if (expandedFromStrip) {
    nextDensity = "compact-meta";
    const expandedBudget = Math.floor(mainH - composerOuterH - headerChromeH - 42);
    nextMaxHeight = Math.min(78, Math.max(54, expandedBudget));
  } else if (naturalDensity === "compact-meta" && submetaUserExpanded && hasSubmeta) {
    nextDensity = "compact-meta";
    const expandedBudget = Math.floor(mainH - composerOuterH - headerChromeH - 44);
    nextMaxHeight = Math.min(ceiling, Math.max(availForProgress, Math.min(fullMin, expandedBudget)));
  } else if (naturalDensity === "strip") {
    nextDensity = "strip";
    nextMaxHeight = stripH;
  } else {
    nextMaxHeight = Math.max(compactMetaMin, availForProgress);
  }

  const changed = currentDensity !== nextDensity || lastAppliedMaxHeight !== nextMaxHeight;
  currentDensity = nextDensity;
  lastAppliedMaxHeight = nextMaxHeight;
  if (host.dataset.density !== nextDensity) host.dataset.density = nextDensity;
  if (expandedFromStrip) host.dataset.expandedFromStrip = "true";
  else delete host.dataset.expandedFromStrip;
  const px = `${nextMaxHeight}px`;
  if (host.style.maxHeight !== px) host.style.maxHeight = px;
  updateDensityControls(focused);

  if (focused && nextDensity !== "strip") {
    syncSubmetaOverflow(focused.submeta);
    if (changed && !focused.text.hidden && focused.stickyBottom) {
      focused.text.scrollTop = focused.text.scrollHeight;
      ensureFocusedVisibleInBar(host, focused);
    }
  }
}

function bindBarScroll(host: HTMLElement) {
  bindBudgetObserver(host);
  if (boundBarHost === host) return;
  boundBarHost = host;
  host.addEventListener(
    "scroll",
    () => {
      if (programmaticBarTarget !== null && Math.abs(host.scrollTop - programmaticBarTarget) <= 2) {
        programmaticBarTarget = null;
        return;
      }
      programmaticBarTarget = null;
      const focused = focusedRunId ? cards.get(focusedRunId) : undefined;
      if (!focused || host.scrollHeight <= host.clientHeight + 2) {
        barUserScrolled = false;
        return;
      }
      const hostRect = host.getBoundingClientRect();
      const targetEl = focused.text.hidden ? focused.root : focused.text;
      const targetRect = targetEl.getBoundingClientRect();
      const targetBottomVisible =
        targetRect.height > 0 && targetRect.bottom <= hostRect.bottom + 4 && targetRect.top >= hostRect.top - 4;
      barUserScrolled = !targetBottomVisible;
    },
    { passive: true },
  );
}

function syncSubmetaOverflow(submeta: HTMLElement) {
  if (submeta.hidden || submeta.clientWidth === 0) {
    submeta.dataset.overflowX = "false";
    return;
  }
  const hasRightOverflow = submeta.scrollWidth - submeta.scrollLeft - submeta.clientWidth > 2;
  submeta.dataset.overflowX = String(hasRightOverflow);
}

function ensureFocusedVisibleInBar(host: HTMLElement, focused: CardRefs) {
  if (barUserScrolled || !focused.stickyBottom) return;
  if (host.scrollHeight <= host.clientHeight + 1) {
    if (host.scrollTop !== 0) {
      programmaticBarTarget = 0;
      host.scrollTop = 0;
    }
    return;
  }
  const hostRect = host.getBoundingClientRect();
  const targetEl = focused.text.hidden ? focused.root : focused.text;
  const targetRect = targetEl.getBoundingClientRect();
  if (targetRect.height <= 0) return;
  let nextTop = host.scrollTop;
  if (targetRect.bottom > hostRect.bottom - 1) {
    nextTop += targetRect.bottom - hostRect.bottom + 2;
  } else if (targetRect.top < hostRect.top + 1) {
    nextTop -= hostRect.top - targetRect.top + 2;
  }
  const maxTop = Math.max(0, host.scrollHeight - host.clientHeight);
  nextTop = Math.max(0, Math.min(maxTop, Math.round(nextTop)));
  if (Math.abs(nextTop - host.scrollTop) > 1) {
    programmaticBarTarget = nextTop;
    host.scrollTop = nextTop;
  }
}

function focusTurn(turnRunId: string) {
  if (focusedRunId === turnRunId) return;
  focusedRunId = turnRunId;
  barUserScrolled = false;
  flushPatchNow();
}

function createCard(turnRunId: string): CardRefs {
  const root = document.createElement("article");
  root.className = "tp-card";
  root.dataset.turnProgress = turnRunId;

  const head = document.createElement("header");
  head.className = "tp-head";
  const name = document.createElement("strong");
  name.className = "tp-name";
  const badge = document.createElement("span");
  badge.className = "tp-badge";
  const count = document.createElement("span");
  count.className = "tp-count";
  count.hidden = true;
  const updates = document.createElement("span");
  updates.className = "tp-updates";
  updates.hidden = true;
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "tp-toggle";
  toggle.hidden = true;
  const meta = document.createElement("small");
  meta.className = "tp-meta";
  head.append(name, badge, count, updates, toggle, meta);

  const submeta = document.createElement("div");
  submeta.className = "tp-submeta";
  submeta.hidden = true;

  const tools = document.createElement("div");
  tools.className = "tp-tools";
  tools.hidden = true;

  const plan = document.createElement("div");
  plan.className = "tp-plan";
  plan.hidden = true;

  const notice = document.createElement("div");
  notice.className = "tp-notice";
  notice.hidden = true;

  submeta.append(tools, plan, notice);

  const text = document.createElement("pre");
  text.className = "tp-text";
  text.hidden = true;

  root.append(head, submeta, text);
  const refs: CardRefs = {
    turnRunId,
    root,
    head,
    name,
    badge,
    count,
    updates,
    toggle,
    meta,
    submeta,
    tools,
    plan,
    notice,
    text,
    stickyBottom: true,
    lastViewedSeq: 0,
    lastClientHeight: 0,
    lastScrollHeight: 0,
  };

  toggle.addEventListener("click", (event) => {
    event.stopPropagation();
    if (currentDensity === "strip") {
      stripUserExpanded = true;
    } else if (naturalDensity === "strip" && stripUserExpanded) {
      stripUserExpanded = false;
    } else if (currentDensity === "compact-meta") {
      submetaUserExpanded = !submetaUserExpanded;
    }
    const host = $("turnProgressBar");
    if (host) syncProgressBudget(host);
  });

  submeta.addEventListener(
    "scroll",
    () => {
      syncSubmetaOverflow(submeta);
    },
    { passive: true },
  );

  root.addEventListener("click", () => {
    if (refs.root.dataset.focused !== "true") focusTurn(turnRunId);
  });
  head.addEventListener("keydown", (event) => {
    if (refs.root.dataset.focused !== "true" && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      focusTurn(turnRunId);
    }
  });

  text.addEventListener(
    "scroll",
    () => {
      if (text.hidden || text.clientHeight === 0) return;
      const gap = text.scrollHeight - text.scrollTop - text.clientHeight;
      // Preserve sticky-bottom tracking across viewport/layout height shrinks instead of
      // misclassifying a smaller clientHeight as a manual user scroll-up.
      if (refs.stickyBottom && text.clientHeight < refs.lastClientHeight && gap > STICKY_TOLERANCE_PX) {
        text.scrollTop = text.scrollHeight;
        refs.lastClientHeight = text.clientHeight;
        refs.lastScrollHeight = text.scrollHeight;
        return;
      }
      refs.lastClientHeight = text.clientHeight;
      refs.lastScrollHeight = text.scrollHeight;
      refs.stickyBottom = gap <= STICKY_TOLERANCE_PX;
    },
    { passive: true },
  );

  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => {
      syncSubmetaOverflow(submeta);
      if (text.hidden || text.clientHeight === 0) return;
      if (refs.stickyBottom && refs.root.dataset.focused === "true") {
        text.scrollTop = text.scrollHeight;
        const host = $("turnProgressBar");
        if (host) ensureFocusedVisibleInBar(host, refs);
      }
      refs.lastClientHeight = text.clientHeight;
      refs.lastScrollHeight = text.scrollHeight;
    });
    ro.observe(text);
    ro.observe(submeta);
    refs.resizeObserver = ro;
  }

  return refs;
}

function updateCard(card: CardRefs, turn: ClientTurnProgress, isFocused: boolean) {
  const zh = language() === "zh-CN";
  const wasFocused = card.root.dataset.focused === "true";
  card.root.dataset.sessionId = turn.sessionId;
  card.root.dataset.stage = turn.stage;
  card.root.dataset.deliveryConfirmed = String(turn.deliveryConfirmed);
  card.root.dataset.truncated = String(turn.truncated);
  card.root.dataset.seq = String(turn.lastSeq);
  card.root.dataset.focused = String(isFocused);

  if (isFocused) {
    card.lastViewedSeq = turn.lastSeq;
    card.head.removeAttribute("role");
    card.head.removeAttribute("tabindex");
    card.head.setAttribute("aria-expanded", "true");
    card.root.dataset.hasUpdates = "false";
    card.updates.hidden = true;
    card.updates.textContent = "";
  } else {
    card.head.setAttribute("role", "button");
    card.head.setAttribute("tabindex", "0");
    card.head.setAttribute("aria-expanded", "false");
    const hasUpdates = turn.lastSeq > card.lastViewedSeq;
    card.root.dataset.hasUpdates = String(hasUpdates);
    card.updates.hidden = !hasUpdates;
    card.updates.textContent = hasUpdates ? (zh ? "有新内容" : "New updates") : "";
  }

  card.name.textContent = senderName(turn.sessionId);
  card.badge.textContent = stageLabel(turn);
  card.meta.textContent = formatElapsed(turn.clockAnchorMs);

  if (turn.tools.length) {
    card.tools.hidden = false;
    card.tools.replaceChildren(
      ...turn.tools.map((tool) => {
        const pill = document.createElement("span");
        pill.className = `tp-tool tp-tool-${tool.status}`;
        pill.dataset.toolStatus = tool.status;
        pill.textContent = tool.name;
        return pill;
      }),
    );
  } else {
    card.tools.hidden = true;
    card.tools.replaceChildren();
  }

  if (turn.hostPlan?.items.length) {
    card.plan.hidden = false;
    const heading = document.createElement("span");
    heading.className = "tp-plan-label";
    heading.textContent = zh ? "宿主临时计划" : "Ephemeral host plan";
    const list = document.createElement("ul");
    list.className = "tp-plan-list";
    for (const item of turn.hostPlan.items) {
      const li = document.createElement("li");
      const statusText = formatPlanStatus(item.status, zh);
      li.textContent = statusText
        ? zh
          ? `${item.title}（${statusText}）`
          : `${item.title} (${statusText})`
        : item.title;
      list.append(li);
    }
    card.plan.replaceChildren(heading, list);
  } else {
    card.plan.hidden = true;
    card.plan.replaceChildren();
  }

  if (turn.truncated) {
    card.notice.hidden = false;
    card.notice.textContent = zh
      ? `仅保留最新 ${formatBytes(turn.textBytes)} 预览（已裁剪较早的 ${formatBytes(turn.omittedBytes)}）`
      : `Showing latest ${formatBytes(turn.textBytes)} preview (${formatBytes(turn.omittedBytes)} earlier trimmed)`;
  } else {
    card.notice.hidden = true;
    card.notice.textContent = "";
  }

  card.submeta.hidden = card.tools.hidden && card.plan.hidden && card.notice.hidden;
  if (isFocused) syncSubmetaOverflow(card.submeta);

  if (turn.text) {
    const wasHidden = card.text.hidden;
    const changed = card.text.textContent !== turn.text;
    const shouldFollow =
      wasHidden ||
      (!wasFocused && isFocused && card.stickyBottom) ||
      card.stickyBottom ||
      card.text.scrollHeight - card.text.scrollTop - card.text.clientHeight <= STICKY_TOLERANCE_PX;
    card.text.hidden = false;
    if (changed) card.text.textContent = turn.text;
    if (isFocused && shouldFollow && (changed || wasHidden || !wasFocused)) {
      card.text.scrollTop = card.text.scrollHeight;
      card.stickyBottom = true;
    }
    if (isFocused) {
      card.lastClientHeight = card.text.clientHeight;
      card.lastScrollHeight = card.text.scrollHeight;
    }
  } else {
    card.text.hidden = true;
    if (card.text.textContent) card.text.textContent = "";
    card.stickyBottom = true;
  }
}

/** Keyed incremental DOM update of #turnProgressBar (zero full-page render, zero snapshot fetch). */
export function renderTurnProgress() {
  const host = $("turnProgressBar");
  if (!host) return;
  bindBarScroll(host);
  const visible = visibleTurns();
  const activeIds = new Set(visible.map((t) => t.turnRunId));
  for (const [id, ref] of [...cards]) {
    if (!activeIds.has(id)) {
      disposeCard(ref);
      cards.delete(id);
    }
  }
  if (!visible.length) {
    host.hidden = true;
    host.style.maxHeight = "";
    delete host.dataset.density;
    focusedRunId = null;
    barUserScrolled = false;
    programmaticBarTarget = null;
    stripUserExpanded = false;
    submetaUserExpanded = false;
    currentDensity = "full";
    naturalDensity = "full";
    lastAppliedMaxHeight = null;
    syncElapsedTicker();
    notifyProgressListeners();
    return;
  }
  if (!focusedRunId || !activeIds.has(focusedRunId)) {
    focusedRunId = visible[0]!.turnRunId;
    barUserScrolled = false;
  }
  host.hidden = false;
  let focusedCard: CardRefs | undefined;
  for (const turn of visible) {
    let card = cards.get(turn.turnRunId);
    if (!card) {
      card = createCard(turn.turnRunId);
      // Seed `lastViewedSeq` for newly created non-focused cards to their initial seq so
      // subsequent live updates while unfocused clearly trigger the unread indicator.
      card.lastViewedSeq = turn.turnRunId === focusedRunId ? turn.lastSeq : 0;
      cards.set(turn.turnRunId, card);
      host.append(card.root);
    }
    const isFocused = turn.turnRunId === focusedRunId;
    updateCard(card, turn, isFocused);
    if (isFocused) focusedCard = card;
  }
  syncProgressBudget(host);
  if (focusedCard && currentDensity !== "strip") {
    ensureFocusedVisibleInBar(host, focusedCard);
  }
  syncElapsedTicker();
  notifyProgressListeners();
}
