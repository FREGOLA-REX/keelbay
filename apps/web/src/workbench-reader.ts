import { groupAsideCitations, humanizeDeliverableName, type GroupedAsideCitation, type WorkbenchStepRole } from "@keelbay/core";
import { api, type AsideCitation, type AsideResponse, type AsideSuggestedAction, type WorktreeDiffReport } from "./api.js";
import { isImeComposing, syncKeyedChildren } from "./dom-utils.js";
import { clearHtmlCache, escapeHtml as h, formatBytes, formatReadableExcerpt, senderName, setHtml, stripPlainMarkdown, timeLabel, toast } from "./format.js";
import { language, tr } from "./locale.js";
import { readPreference, writePreference } from "./preferences.js";
import { syncUrlFromState } from "./router.js";
import { $, model, room, session, ui } from "./state.js";
import { getActiveRoomTurns, getActiveTurnSummaries, onTurnProgressSummary, type TurnProgressSummary } from "./turn-progress.js";
import { copyText } from "./viewer/copy.js";
import type { DiffHandle } from "./viewer/diff.js";
import { codeLang, kindBadge, type ViewerKind } from "./viewer/kind.js";
import { displayJson } from "./viewer/json-document.js";
import type { SourceMatch } from "./viewer/source.js";
import { readOriginal } from "./work-original.js";
import { getStoredDraftWorkIds, purgeWorkDraft } from "./work-actions.js";
import type { Work } from "./work-model.js";
import { workProgressLabel } from "./work-progress.js";

export type AsideAnchor = {
  label: string;
  targetKind: "room" | "work" | "document" | "worktree" | "session" | "workspace";
  roomId?: string;
  workId?: string;
  sessionId?: string;
  bindingEpoch?: number;
  workRevision?: number;
  policyEpoch?: number;
  targetRef?: string;
};

export type ReturnAnchor = {
  focusEl?: HTMLElement | null;
  scrollEl?: HTMLElement | null;
  scrollTop?: number;
  label?: string | (() => string);
  onReturn?: () => void;
};

export function resolveReturnLabel(label: ReturnAnchor["label"], fallback: string): string {
  if (!label) return fallback;
  return typeof label === "function" ? label() : label;
}

type ReaderTabSource =
  | { kind: "artifact"; artifactId: string; match?: SourceMatch }
  | {
      kind: "work_original";
      workId: string;
      attemptId?: string;
      stepId?: string;
      reviewedInputDigest?: string;
      ref: string;
      name: string;
      mime?: string;
      byteSize?: number;
      contentHash?: string;
      manifest?: string[];
      targetFile?: string;
      targetLine?: number;
    }
  | { kind: "worktree_diff"; worktreeId: string; branch: string; targetFile?: string; targetLine?: number }
  | { kind: "document"; docKind: ViewerKind; text: string; caption?: string; workId?: string; workRevision?: number; worktreeId?: string }
  | {
      kind: "custom_work_file";
      workId?: string;
      name: string;
      mime: string;
      byteSize: number;
      caption: string;
      match?: SourceMatch;
      manifest?: string[];
    };

type ReaderTab = {
  id: string;
  title: string;
  badge: string;
  viewerKind: ViewerKind;
  viewMode?: "preview" | "table" | "tree" | "source";
  source: ReaderTabSource;
  openedPolicyEpoch?: number;
  workId?: string;
  worktreeId?: string;
  revoked: boolean;
  loading: boolean;
  error?: string;
  text?: string;
  rawBytes?: ArrayBuffer;
  downloadName?: string;
  downloadUrl?: string;
  mediaBlobUrl?: string;
  diffReport?: WorktreeDiffReport;
  scrollTop: number;
  returnAnchor?: ReturnAnchor;
  diffHandle?: DiffHandle;
  renderSeq: number;
};

const MAX_READER_TABS = 12;
const MAX_ASIDE_SCOPES = 24;

type AsideScopeState = {
  key: string;
  anchor: AsideAnchor;
  draft: string;
  response: AsideResponse | null;
  error: string;
  loading: boolean;
  staleReason?: string;
  scrubbed?: boolean;
};

/** Hard security guard: strictly reject any external URL — right-pane Reader ONLY allows
 * local blob URLs created from authorized bytes or same-origin `/api/artifacts/...` paths. */
export function assertLocalAuthorizedUrl(url: string): string {
  if (!url) throw new Error("empty_local_url");
  if (url.startsWith("blob:")) return url;
  if (url.startsWith("/api/artifacts/") || url.startsWith("/api/worktrees/")) return url;
  try {
    const parsed = new URL(url, window.location.origin);
    if (parsed.origin === window.location.origin && parsed.pathname.startsWith("/api/")) {
      return parsed.pathname + parsed.search;
    }
  } catch {
    // fall through
  }
  throw new Error("external_url_iframe_forbidden");
}

const tabs = new Map<string, ReaderTab>();
const asideScopes = new Map<string, AsideScopeState>();
let activeTabId = "";
let asideAnchor: AsideAnchor | null = null;
let activeAsideScopeKey = "";
let asideReqSeq = 0;
let asideAbort: AbortController | null = null;
let lastKnownInstance = "";
let lastRevalidatedEpoch: number | undefined;
let worktreeRevalidateSeq = 0;
let initialized = false;
let onNavigateWork: ((workId: string, ref?: string) => void) | undefined;
let onInspectMsg: ((messageId: string) => void) | undefined;

// Mounted shell references inside #inspector (persisted across renders to preserve IME, drafts & scroll).
let shellMounted = false;
let barEl: HTMLElement | null = null;
let summaryEl: HTMLElement | null = null;
let detailsHostEl: HTMLElement | null = null;
let readerHostEl: HTMLElement | null = null;
let asideHostEl: HTMLElement | null = null;
let queryPaneEl: HTMLElement | null = null;
let queryPreviewOpen = false;
let openedInspectorForPreview = false;
let asideInputEl: HTMLTextAreaElement | null = null;
let asideSubmitEl: HTMLButtonElement | null = null;
let asideAnchorEl: HTMLElement | null = null;
let asideResultEl: HTMLElement | null = null;
let asideErrorEl: HTMLElement | null = null;
let readerTabListEl: HTMLElement | null = null;
let readerMetaEl: HTMLElement | null = null;
let readerBodyEl: HTMLElement | null = null;

const RIGHT_PANE_WIDTH_KEY = "keelbay.rightPaneWidth";
const MIN_RIGHT_PANE_WIDTH = 300;
const DEFAULT_RIGHT_PANE_WIDTH = 420;

function clampRightPaneWidth(px: number): number {
  const maxWidth = Math.max(MIN_RIGHT_PANE_WIDTH, Math.min(960, Math.round(window.innerWidth * 0.68)));
  return Math.max(MIN_RIGHT_PANE_WIDTH, Math.min(maxWidth, Math.round(px)));
}

function applyRightPaneWidth(px: number, persist = false) {
  const clamped = clampRightPaneWidth(px);
  const shell = document.getElementById("contentShell") ?? document.querySelector<HTMLElement>(".content-shell");
  if (shell) shell.style.setProperty("--right-pane-width", `${clamped}px`);
  const seam = document.getElementById("rightPaneSeam");
  if (seam) seam.setAttribute("aria-valuenow", String(clamped));
  if (persist) writePreference(RIGHT_PANE_WIDTH_KEY, String(clamped));
}

function bindRightPaneSeam() {
  const seam = document.getElementById("rightPaneSeam");
  if (!seam || seam.dataset.bound === "1") return;
  seam.dataset.bound = "1";
  const saved = Number(readPreference(RIGHT_PANE_WIDTH_KEY));
  applyRightPaneWidth(Number.isFinite(saved) && saved >= MIN_RIGHT_PANE_WIDTH ? saved : DEFAULT_RIGHT_PANE_WIDTH, false);

  let dragging = false;
  let startX = 0;
  let startWidth = DEFAULT_RIGHT_PANE_WIDTH;
  const currentWidth = () => {
    const shell = document.getElementById("contentShell") ?? document.querySelector<HTMLElement>(".content-shell");
    const raw = shell ? getComputedStyle(shell).getPropertyValue("--right-pane-width").trim() : "";
    const parsed = parseFloat(raw);
    return Number.isFinite(parsed) && parsed >= MIN_RIGHT_PANE_WIDTH ? parsed : DEFAULT_RIGHT_PANE_WIDTH;
  };

  seam.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    dragging = true;
    startX = ev.clientX;
    startWidth = currentWidth();
    seam.classList.add("dragging");
    document.body.classList.add("resizing-right-pane");
    seam.setPointerCapture?.(ev.pointerId);
    ev.preventDefault();
  });
  seam.addEventListener("pointermove", (ev) => {
    if (!dragging) return;
    applyRightPaneWidth(startWidth + (startX - ev.clientX), false);
  });
  const endDrag = (ev: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    seam.classList.remove("dragging");
    document.body.classList.remove("resizing-right-pane");
    try {
      seam.releasePointerCapture?.(ev.pointerId);
    } catch {
      // ignore
    }
    applyRightPaneWidth(currentWidth(), true);
  };
  seam.addEventListener("pointerup", endDrag);
  seam.addEventListener("pointercancel", endDrag);
  seam.addEventListener("dblclick", () => applyRightPaneWidth(DEFAULT_RIGHT_PANE_WIDTH, true));
  seam.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      applyRightPaneWidth(currentWidth() + 32, true);
    } else if (ev.key === "ArrowRight") {
      ev.preventDefault();
      applyRightPaneWidth(currentWidth() - 32, true);
    } else if (ev.key === "Home") {
      ev.preventDefault();
      applyRightPaneWidth(DEFAULT_RIGHT_PANE_WIDTH, true);
    }
  });
}

export function bindRightWorkbench(opts: {
  onOpenWork?: (workId: string, ref?: string) => void;
  onInspectMessage?: (messageId: string) => void;
}) {
  onNavigateWork = opts.onOpenWork;
  onInspectMsg = opts.onInspectMessage;
  bindRightPaneSeam();
  if (initialized) return;
  initialized = true;
  onTurnProgressSummary((active) => renderTurnSummary(active));
}

/** Ensure the right-pane 3-tab wrapper exists inside `#inspector`, returning the `#inspectorDetailsPane`
 * host where the classic Room/Session/Message Inspector renders (preserving `#inspector .shared-files`). */
export function ensureRightPaneShell(): HTMLElement {
  const inspector = $("inspector");
  if (shellMounted && detailsHostEl && inspector.contains(detailsHostEl)) {
    syncRightPaneLabels();
    syncRightPaneVisibility();
    return detailsHostEl;
  }

  inspector.replaceChildren();
  const bar = document.createElement("div");
  bar.id = "rightPaneBar";
  bar.className = "right-pane-bar";
  bar.setAttribute("role", "tablist");

  const mkTab = (id: "details" | "reader" | "aside") => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "rp-tab";
    btn.dataset.rightTab = id;
    btn.setAttribute("role", "tab");
    btn.addEventListener("click", () => setRightTab(id));
    return btn;
  };
  const tDetails = mkTab("details");
  const tReader = mkTab("reader");
  const tAside = mkTab("aside");
  tAside.id = "asideQuickBtn";
  tAside.classList.add("rp-tab-aside");

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "rp-collapse";
  closeBtn.dataset.toggleRightPane = "";
  closeBtn.textContent = "×";
  closeBtn.addEventListener("click", () => toggleRightPane(false));

  bar.append(tDetails, tReader, tAside, closeBtn);

  const summary = document.createElement("div");
  summary.id = "rightTurnSummary";
  summary.className = "right-turn-summary";
  summary.hidden = true;

  const detailsHost = document.createElement("div");
  detailsHost.id = "inspectorDetailsPane";
  detailsHost.className = "rp-pane rp-details-pane";

  const readerHost = document.createElement("div");
  readerHost.id = "inspectorReaderPane";
  readerHost.className = "rp-pane rp-reader-pane";
  readerHost.hidden = true;
  buildReaderPane(readerHost);

  const asideHost = document.createElement("div");
  asideHost.id = "inspectorAsidePane";
  asideHost.className = "rp-pane rp-aside-pane";
  asideHost.hidden = true;
  buildAsidePane(asideHost);

  const zhInit = language() === "zh-CN";
  const queryPane = document.createElement("section");
  queryPane.id = "queryDialog";
  queryPane.className = "rp-pane rp-preview-pane";
  queryPane.setAttribute("aria-labelledby", "queryTitle");
  queryPane.hidden = true;
  queryPane.innerHTML = `<div class="rp-preview-head">
      <div>
        <span class="room-eyebrow" id="queryEyebrow">${h(zhInit ? "发送前预览" : "Send preview")}</span>
        <h2 id="queryTitle">${h(tr("What they receive"))}</h2>
      </div>
      <button type="button" class="dialog-close" aria-label="${h(tr("Close preview"))}">×</button>
    </div>
    <select aria-label="${h(tr("Preview recipient"))}" id="queryRecipient" hidden></select>
    <dl id="querySummary" class="rp-preview-summary">
      <div class="rp-preview-row" id="queryDescRow"><dt id="queryDescLabel"></dt><dd id="queryDescription" class="dialog-description"></dd></div>
      <div class="rp-preview-row" id="queryNotifyRow" hidden><dt id="queryNotifyLabel"></dt><dd id="queryNotifyValue"></dd></div>
      <div class="rp-preview-row" id="queryMaterialsRow" hidden><dt id="queryMaterialsLabel"></dt><dd id="queryMaterialsValue"></dd></div>
    </dl>
    <section id="queryDraft" hidden><strong></strong><pre></pre></section>
    <details id="queryRawDetails" class="tech-details rp-preview-raw">
      <summary id="queryRawSummary"></summary>
      <div class="query-meta" id="queryMeta"></div>
      <div class="query-actions"><small id="queryLabel"></small><button type="button" class="text-button" id="copyQuery"></button></div>
      <pre id="queryPreview"></pre>
    </details>
    <p id="queryFooter" class="rp-preview-footer" hidden></p>`;
  queryPane.querySelector<HTMLButtonElement>(".dialog-close")!.addEventListener("click", () => {
    closeQueryPreviewPane();
  });

  inspector.append(bar, summary, detailsHost, readerHost, asideHost, queryPane);
  barEl = bar;
  summaryEl = summary;
  detailsHostEl = detailsHost;
  readerHostEl = readerHost;
  asideHostEl = asideHost;
  queryPaneEl = queryPane;
  shellMounted = true;

  syncRightPaneLabels();
  syncRightPaneVisibility();
  renderTurnSummary(getActiveTurnSummaries());
  return detailsHost;
}

function buildReaderPane(host: HTMLElement) {
  const tabList = document.createElement("div");
  tabList.id = "readerTabBar";
  tabList.className = "reader-tab-bar";
  tabList.setAttribute("role", "tablist");

  const meta = document.createElement("div");
  meta.id = "readerMetaBar";
  meta.className = "reader-meta-bar";

  const body = document.createElement("div");
  body.id = "readerBody";
  body.className = "reader-body";
  body.tabIndex = 0;
  body.addEventListener(
    "scroll",
    () => {
      const active = tabs.get(activeTabId);
      if (active) active.scrollTop = body.scrollTop;
    },
    { passive: true },
  );

  host.append(tabList, meta, body);
  readerTabListEl = tabList;
  readerMetaEl = meta;
  readerBodyEl = body;
}

function buildAsidePane(host: HTMLElement) {
  const header = document.createElement("div");
  header.className = "aside-header";
  header.innerHTML = `<div class="aside-head-row"><strong data-aside-title></strong><span class="aside-ro-badge" data-aside-ro></span></div><div id="asideAnchorChip" class="aside-anchor-chip"></div>`;

  const form = document.createElement("form");
  form.id = "asideForm";
  form.className = "aside-form";

  const input = document.createElement("textarea");
  input.id = "asideInput";
  input.rows = 3;
  input.maxLength = 4000;

  const actions = document.createElement("div");
  actions.className = "aside-actions";
  const submit = document.createElement("button");
  submit.id = "asideSubmit";
  submit.type = "submit";
  submit.className = "button primary";
  const clearBtn = document.createElement("button");
  clearBtn.id = "asideClear";
  clearBtn.type = "button";
  clearBtn.className = "text-button";
  clearBtn.addEventListener("click", () => {
    const scope = currentAsideScope();
    scope.draft = "";
    scope.response = null;
    scope.error = "";
    scope.staleReason = undefined;
    scope.scrubbed = false;
    input.value = "";
    renderAsideScope(scope, false);
    input.focus();
  });
  actions.append(clearBtn, submit);
  form.append(input, actions);

  input.addEventListener("input", () => {
    currentAsideScope().draft = input.value;
  });
  input.addEventListener("keydown", (event) => {
    // Full CJK IME guard (`UX-PRE-01`)
    if (isImeComposing(event)) return;
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitAside();
  });

  const errEl = document.createElement("p");
  errEl.id = "asideError";
  errEl.className = "aside-error";
  errEl.setAttribute("role", "alert");
  errEl.hidden = true;

  const result = document.createElement("div");
  result.id = "asideResult";
  result.className = "aside-result";

  host.append(header, form, errEl, result);
  asideAnchorEl = header.querySelector("#asideAnchorChip");
  asideInputEl = input;
  asideSubmitEl = submit;
  asideErrorEl = errEl;
  asideResultEl = result;
}

export function openQueryPreviewPane() {
  ensureRightPaneShell();
  if (!queryPreviewOpen) {
    openedInspectorForPreview = !isRightPaneOpen();
  }
  queryPreviewOpen = true;
  openRightPane();
  syncRightPaneVisibility();
  if (queryPaneEl) queryPaneEl.scrollTop = 0;
}

export function closeQueryPreviewPane(opts?: { keepDrawer?: boolean }) {
  const wasOpen = queryPreviewOpen;
  queryPreviewOpen = false;
  if (queryPaneEl) {
    queryPaneEl.hidden = true;
    queryPaneEl.removeAttribute("open");
  }
  syncRightPaneVisibility();
  if (wasOpen && openedInspectorForPreview && !opts?.keepDrawer) {
    openedInspectorForPreview = false;
    toggleRightPane(false);
  } else if (!wasOpen) {
    openedInspectorForPreview = false;
  }
}

export function isQueryPreviewOpen(): boolean {
  return Boolean(queryPreviewOpen && queryPaneEl && !queryPaneEl.hidden && queryPaneEl.hasAttribute("open"));
}

export function setRightTab(tab: "details" | "reader" | "aside", openDrawer = true) {
  ui.rightTab = tab;
  if (queryPreviewOpen) closeQueryPreviewPane({ keepDrawer: true });
  if (openDrawer) openRightPane();
  ensureRightPaneShell();
  syncRightPaneLabels();
  syncRightPaneVisibility();
  if (tab === "reader") {
    renderReaderTabs();
    renderActiveReaderTab();
  } else if (tab === "aside") {
    syncAsideContextOnRender();
    const scope = currentAsideScope();
    renderAsideScope(scope, document.activeElement !== asideInputEl);
  }
}

export function openRightPane() {
  const wide = window.matchMedia("(min-width: 1280px)").matches;
  const shell = document.querySelector<HTMLElement>(".content-shell");
  if (wide) {
    ui.inspectorCollapsed = false;
    shell?.classList.remove("inspector-collapsed");
  } else {
    $("inspector").classList.add("open");
  }
  $("showInspector")?.setAttribute("aria-expanded", "true");
}

export function toggleRightPane(forceOpen?: boolean) {
  const wide = window.matchMedia("(min-width: 1280px)").matches;
  const shell = document.querySelector<HTMLElement>(".content-shell");
  const panel = $("inspector");
  if (wide) {
    const nextOpen = forceOpen !== undefined ? forceOpen : ui.inspectorCollapsed;
    ui.inspectorCollapsed = !nextOpen;
    shell?.classList.toggle("inspector-collapsed", ui.inspectorCollapsed);
    if (!nextOpen) panel.classList.remove("open");
    $("showInspector")?.setAttribute("aria-expanded", String(!ui.inspectorCollapsed));
  } else {
    const nextOpen = forceOpen !== undefined ? forceOpen : !panel.classList.contains("open");
    panel.classList.toggle("open", nextOpen);
    $("showInspector")?.setAttribute("aria-expanded", String(nextOpen));
    if (nextOpen) panel.scrollTop = 0;
  }
}

export function isRightPaneOpen(): boolean {
  const wide = window.matchMedia("(min-width: 1280px)").matches;
  return wide ? !ui.inspectorCollapsed : $("inspector").classList.contains("open");
}

function syncRightPaneLabels() {
  if (!barEl) return;
  const zh = language() === "zh-CN";
  barEl.setAttribute("aria-label", zh ? "右侧工作区" : "Right pane");
  const dBtn = barEl.querySelector<HTMLButtonElement>('[data-right-tab="details"]');
  const rBtn = barEl.querySelector<HTMLButtonElement>('[data-right-tab="reader"]');
  const aBtn = barEl.querySelector<HTMLButtonElement>('[data-right-tab="aside"]');
  const cBtn = barEl.querySelector<HTMLButtonElement>("[data-toggle-right-pane]");
  if (dBtn) dBtn.textContent = zh ? "详情" : "Details";
  if (rBtn) {
    const count = tabs.size;
    rBtn.textContent = count ? (zh ? `阅读 (${count})` : `Reader (${count})`) : zh ? "阅读" : "Reader";
  }
  if (aBtn) aBtn.textContent = zh ? "旁问" : "Ask aside";
  if (cBtn) {
    cBtn.title = zh ? "收起右侧栏" : "Collapse right pane";
    cBtn.setAttribute("aria-label", cBtn.title);
  }
  if (asideHostEl) {
    const title = asideHostEl.querySelector<HTMLElement>("[data-aside-title]");
    const ro = asideHostEl.querySelector<HTMLElement>("[data-aside-ro]");
    const clearBtn = asideHostEl.querySelector<HTMLButtonElement>("#asideClear");
    if (title) title.textContent = zh ? "向当前上下文旁问" : "Ask aside (read-only)";
    if (ro) ro.textContent = zh ? "只读 · 不写入房间" : "Read-only · Zero side effects";
    if (asideInputEl) {
      asideInputEl.placeholder = zh
        ? "就当前交付、原件或房间约束提问（Ctrl/⌘+Enter 发送，不打断在途工作）…"
        : "Ask about the current work, diff, or room constraints (Ctrl/⌘+Enter; won't interrupt active turns)…";
      asideInputEl.setAttribute("aria-label", zh ? "旁问问题" : "Aside question");
    }
    const curLoading = asideScopes.get(activeAsideScopeKey)?.loading ?? false;
    if (asideSubmitEl) asideSubmitEl.textContent = curLoading ? (zh ? "检索中…" : "Checking…") : zh ? "只读旁问" : "Ask aside";
    if (clearBtn) clearBtn.textContent = zh ? "清空" : "Clear";
  }
  if (queryPaneEl) {
    const qClose = queryPaneEl.querySelector<HTMLButtonElement>(".dialog-close");
    const qRecipient = queryPaneEl.querySelector<HTMLSelectElement>("#queryRecipient");
    if (qClose) qClose.setAttribute("aria-label", tr("Close preview"));
    if (qRecipient) qRecipient.setAttribute("aria-label", tr("Preview recipient"));
    if (!queryPreviewOpen) {
      const qEyebrow = queryPaneEl.querySelector<HTMLElement>("#queryEyebrow");
      const qTitle = queryPaneEl.querySelector<HTMLElement>("#queryTitle");
      if (qEyebrow) qEyebrow.textContent = zh ? "发送前预览" : "Send preview";
      if (qTitle) qTitle.textContent = tr("What they receive");
    }
  }
}

function syncRightPaneVisibility() {
  if (!barEl || !detailsHostEl || !readerHostEl || !asideHostEl) return;
  for (const btn of barEl.querySelectorAll<HTMLButtonElement>("[data-right-tab]")) {
    const selected = !queryPreviewOpen && btn.dataset.rightTab === ui.rightTab;
    btn.setAttribute("aria-selected", String(selected));
    btn.tabIndex = selected ? 0 : -1;
  }
  detailsHostEl.hidden = queryPreviewOpen || ui.rightTab !== "details";
  readerHostEl.hidden = queryPreviewOpen || ui.rightTab !== "reader";
  asideHostEl.hidden = queryPreviewOpen || ui.rightTab !== "aside";
  if (queryPaneEl) {
    queryPaneEl.hidden = !queryPreviewOpen;
    if (queryPreviewOpen) queryPaneEl.setAttribute("open", "");
    else queryPaneEl.removeAttribute("open");
  }
}

function renderTurnSummary(active: readonly TurnProgressSummary[]) {
  if (!summaryEl) return;
  const currentRoomId = ui.selection.kind === "room" ? room().id : "";
  const scoped = getActiveRoomTurns(currentRoomId, active);
  summaryEl.hidden = scoped.length === 0;
  if (!scoped.length) {
    setHtml(summaryEl, "");
    return;
  }
  const zh = language() === "zh-CN";
  const stageText = (t: TurnProgressSummary) =>
    !t.deliveryConfirmed
      ? zh
        ? "待宿主确认"
        : "Waiting host"
      : t.stage === "tool_running"
        ? zh
          ? "执行工具"
          : "Tool running"
        : t.stage === "streaming" || t.textBytes > 0
          ? zh
            ? "实时流式"
            : "Streaming"
          : zh
            ? "后台处理中（暂未输出）"
            : "Working in background";
  setHtml(
    summaryEl,
    `<div class="rts-head"><strong><i class="live-dot"></i> ${zh ? "在途实时进度" : "Live turns"} (${scoped.length})</strong><button type="button" class="text-button" data-view="chat">${zh ? "查看流 ↗" : "Open chat ↗"}</button></div>` +
      scoped
        .slice(0, 4)
        .map(
          (t) =>
            `<div class="rts-row"><span>${h(senderName(t.sessionId))}</span><small>${h(stageText(t))} · ${t.elapsedSec}s${t.toolCount ? (zh ? ` · ${t.toolCount} 次工具` : ` · ${t.toolCount} tools`) : ""}</small></div>`,
        )
        .join(""),
  );
}

// ── Ask Aside (Read-Only Side Question strictly isolated per room/target/revision, contract-check/02/04) ──

function currentPolicyEpoch(): number | undefined {
  const epoch = ui.snapshot?.policyEpoch;
  return typeof epoch === "number" && Number.isInteger(epoch) && epoch >= 0 ? epoch : undefined;
}

function activeRoomId(): string | undefined {
  return ui.selection.kind === "room" ? room().id || undefined : undefined;
}

function defaultAsideAnchor(): AsideAnchor {
  const epoch = currentPolicyEpoch();
  if (ui.selection.kind === "room") {
    const curRoom = room();
    return {
      label: curRoom.label,
      targetKind: "room",
      ...(curRoom.id ? { roomId: curRoom.id } : {}),
      ...(epoch !== undefined ? { policyEpoch: epoch } : {}),
    };
  }
  if (ui.selection.kind === "session") {
    const target = session(ui.selection.id);
    return {
      label: target?.name ?? ui.selection.id,
      targetKind: "session",
      sessionId: ui.selection.id,
      bindingEpoch: target?.bindingEpoch ?? 1,
      ...(epoch !== undefined ? { policyEpoch: epoch } : {}),
    };
  }
  return {
    label: tr("Workspace"),
    targetKind: "workspace",
    ...(epoch !== undefined ? { policyEpoch: epoch } : {}),
  };
}

function isAsideScopeQueryable(a: AsideAnchor): boolean {
  return Boolean(a.roomId || a.workId);
}

function asideScopeKey(a: AsideAnchor): string {
  return [
    a.targetKind,
    a.roomId ?? "",
    a.workId ?? "",
    a.sessionId ?? "",
    a.bindingEpoch !== undefined ? String(a.bindingEpoch) : "",
    a.targetRef ?? "",
    a.workRevision !== undefined ? String(a.workRevision) : "",
  ].join("|");
}

function resolveAsideAnchor(): AsideAnchor {
  const curRoomId = activeRoomId();
  // Never keep a prior room's explicit anchor alive after navigating to another room or leaving rooms (`contract-check`).
  if (asideAnchor && asideAnchor.roomId) {
    if (ui.selection.kind === "room" && curRoomId && asideAnchor.roomId !== curRoomId) {
      asideAnchor = null;
    } else if (ui.selection.kind !== "room") {
      asideAnchor = null;
    }
  }
  return asideAnchor ?? defaultAsideAnchor();
}

function getOrCreateAsideScope(anchor: AsideAnchor): AsideScopeState {
  const key = asideScopeKey(anchor);
  let scope = asideScopes.get(key);
  if (!scope) {
    scope = {
      key,
      anchor: { ...anchor },
      draft: "",
      response: null,
      error: "",
      loading: false,
    };
    asideScopes.set(key, scope);
    while (asideScopes.size > MAX_ASIDE_SCOPES) {
      const oldest = [...asideScopes.keys()].find((k) => k !== key);
      if (!oldest) break;
      asideScopes.delete(oldest);
    }
  } else {
    scope.anchor = { ...scope.anchor, label: anchor.label };
  }
  return scope;
}

function currentAsideScope(): AsideScopeState {
  const anchor = resolveAsideAnchor();
  const next = getOrCreateAsideScope(anchor);
  if (activeAsideScopeKey && activeAsideScopeKey !== next.key) {
    const prev = asideScopes.get(activeAsideScopeKey);
    if (prev && asideInputEl) prev.draft = asideInputEl.value;
    // Cancel any in-flight request from the previous scope so late responses never bleed across targets/rooms.
    asideAbort?.abort();
    asideAbort = null;
    if (prev) prev.loading = false;
  }
  activeAsideScopeKey = next.key;
  return next;
}

export function setAsideAnchor(anchor: AsideAnchor | null, openAside = false) {
  // Save current draft before switching target
  if (activeAsideScopeKey && asideInputEl) {
    const prev = asideScopes.get(activeAsideScopeKey);
    if (prev) prev.draft = asideInputEl.value;
  }
  asideAnchor = anchor
    ? {
        ...anchor,
        ...(anchor.policyEpoch !== undefined ? { policyEpoch: anchor.policyEpoch } : {}),
      }
    : null;
  const scope = currentAsideScope();
  if (openAside) {
    setRightTab("aside", true);
    renderAsideScope(scope, true);
    asideInputEl?.focus();
  } else {
    renderAsideScope(scope, true);
  }
}

export function openAsideForTarget(anchor: AsideAnchor) {
  setAsideAnchor(anchor, true);
}

/** When switching selected work inside Delivery view, if Ask Aside was anchored to a different work
 * in the same room, switch its anchor cleanly to the newly selected work so prior work answers never sit
 * beside a different delivery (`contract-check` / `pg-b3-0936`). */
export function syncAsideWorkAnchor(work?: { workId: string; roomId: string; revision: number; objective: string }) {
  if (!asideAnchor || asideAnchor.targetKind !== "work") return;
  if (!work) {
    setAsideAnchor(null, false);
    return;
  }
  if (asideAnchor.workId !== work.workId) {
    const liveEpoch = currentPolicyEpoch();
    setAsideAnchor(
      {
        label: work.objective.slice(0, 48),
        targetKind: "work",
        roomId: work.roomId,
        workId: work.workId,
        workRevision: work.revision,
        ...(liveEpoch !== undefined ? { policyEpoch: liveEpoch } : {}),
      },
      false,
    );
  }
}

/** Called on every snapshot/SSE render & delivery refresh to enforce room/DM isolation,
 * policyEpoch revocation memory release, work revision/state/step drift invalidation, and re-pair wipe (`contract-check`). */
export function syncAsideContextOnRender(
  liveWork?: { workId: string; revision: number; state: string; control: string; logLength?: number; steps?: ReadonlyArray<{ id: string; status: string }> },
  revokedWorkId?: string,
) {
  const instance = ui.snapshot?.cursor?.instance ?? "";
  if (lastKnownInstance && instance && instance !== lastKnownInstance) {
    asideAbort?.abort();
    asideAbort = null;
    asideScopes.clear();
    asideAnchor = null;
    activeAsideScopeKey = "";
  }
  if (instance) lastKnownInstance = instance;

  const liveEpoch = currentPolicyEpoch();
  const snapshotSeq = ui.snapshot?.cursor?.event;
  const wp = ui.snapshot?.workProgress;

  for (const scope of asideScopes.values()) {
    const res = scope.response;
    if (!res) continue;

    // 1) Policy epoch advance (grant/member revocation, access change) -> release response/citations from memory immediately!
    if (liveEpoch !== undefined && res.anchor.policyEpoch !== liveEpoch) {
      scope.response = null;
      scope.staleReason = "policy_epoch_changed";
      scope.scrubbed = true;
      continue;
    }

    // 2) Explicitly unavailable/revoked work -> release response/citations from memory immediately!
    if (revokedWorkId && res.anchor.workId === revokedWorkId) {
      scope.response = null;
      scope.staleReason = "work_unavailable";
      scope.scrubbed = true;
      continue;
    }

    // 3) Live work revision/state/control/step change -> mark outdated & disable old buttons immediately!
    //    CODEX-V3-contract-check: Guard against lagging pre-SSE snapshots AND lagging in-flight `work_get`
    //    responses (including same-revision `pause -> resume` transitions where only `control` / `logLength`
    //    / `eventSeq` advance): never allow an older monotonic watermark to mark a fresh Aside answer stale!
    const snapshotPredatesAside =
      res.anchor.eventSeq !== undefined && snapshotSeq !== undefined && snapshotSeq < res.anchor.eventSeq;
    if (liveWork && res.anchor.workId === liveWork.workId) {
      const workPredatesAside =
        (res.anchor.workRevision !== undefined && liveWork.revision < res.anchor.workRevision) ||
        (res.anchor.workLogLength !== undefined &&
          liveWork.logLength !== undefined &&
          liveWork.logLength < res.anchor.workLogLength);
      if (workPredatesAside) {
        // Lagging work payload predating this fresh Aside response — never falsely mark stale.
      } else if (res.anchor.workRevision !== undefined && liveWork.revision > res.anchor.workRevision) {
        scope.staleReason = "work_revision_changed";
      } else if (res.workState && (liveWork.state !== res.workState.state || liveWork.control !== res.workState.control)) {
        scope.staleReason = liveWork.control !== "active" ? "work_not_active" : "work_state_changed";
      } else if (res.workState && liveWork.steps) {
        const liveSig = liveWork.steps.map((s) => `${s.id}:${s.status}`).join(",");
        const asideSig = res.workState.steps.map((s) => `${s.stepId}:${s.status}`).join(",");
        if (liveSig !== asideSig) scope.staleReason = "work_state_changed";
      }
    } else if (wp && res.anchor.workId === wp.workId) {
      if (snapshotPredatesAside || (res.anchor.workRevision !== undefined && wp.revision < res.anchor.workRevision)) {
        // Lagging snapshot predating this fresh Aside response — never falsely mark stale.
      } else if (res.anchor.workRevision !== undefined && wp.revision > res.anchor.workRevision) {
        scope.staleReason = "work_revision_changed";
      } else if (res.workState && wp.state !== res.workState.state) {
        scope.staleReason = "work_state_changed";
      }
    }
  }

  // Re-evaluate active scope (handles room switch & DM switch -> auto-reset to new scope!)
  const prevKey = activeAsideScopeKey;
  const scope = currentAsideScope();
  const switched = prevKey !== scope.key;
  if (asideHostEl) {
    renderAsideScope(scope, switched);
  }
}

/** Sync Ask Aside against WorkOverview summaries (even when not on #deliveryView) so work
 * revision/state/step changes invalidate stale Ask Aside answers on any tab (`contract-check`). */
export function syncAsideWorkSummaries(
  summaries: ReadonlyArray<{ workId: string; revision: number; state: string; steps?: ReadonlyArray<{ id: string; status: string }> }>,
) {
  if (!asideScopes.size) return;
  let changed = false;
  const byId = new Map(summaries.map((s) => [s.workId, s]));
  const snapshotSeq = ui.snapshot?.cursor?.event;
  for (const scope of asideScopes.values()) {
    const res = scope.response;
    if (!res?.anchor.workId) continue;
    const live = byId.get(res.anchor.workId);
    if (!live) continue;
    if (
      (res.anchor.workRevision !== undefined && live.revision < res.anchor.workRevision) ||
      (res.anchor.eventSeq !== undefined && snapshotSeq !== undefined && snapshotSeq < res.anchor.eventSeq)
    ) {
      continue;
    }
    if (res.anchor.workRevision !== undefined && live.revision > res.anchor.workRevision) {
      if (scope.staleReason !== "work_revision_changed") {
        scope.staleReason = "work_revision_changed";
        changed = true;
      }
    } else if (res.workState && live.state !== res.workState.state) {
      if (scope.staleReason !== "work_state_changed") {
        scope.staleReason = "work_state_changed";
        changed = true;
      }
    } else if (res.workState && live.steps) {
      const liveSig = live.steps.map((s) => `${s.id}:${s.status}`).join(",");
      const asideSig = res.workState.steps.map((s) => `${s.stepId}:${s.status}`).join(",");
      if (liveSig !== asideSig && scope.staleReason !== "work_state_changed") {
        scope.staleReason = "work_state_changed";
        changed = true;
      }
    }
  }
  if (changed && asideHostEl) {
    renderAsideScope(currentAsideScope(), false);
  }
}

function renderAsideScope(scope: AsideScopeState, syncInput: boolean) {
  renderAsideAnchor(scope);
  if (asideInputEl && syncInput) {
    asideInputEl.value = scope.draft;
  }
  const queryable = isAsideScopeQueryable(scope.anchor);
  if (asideSubmitEl) asideSubmitEl.disabled = scope.loading || !queryable;
  if (asideErrorEl) {
    asideErrorEl.hidden = !scope.error;
    asideErrorEl.textContent = scope.error;
  }
  syncRightPaneLabels();
  renderAsideResult(scope);
}

function renderAsideAnchor(scope = currentAsideScope()) {
  if (!asideAnchorEl) return;
  const zh = language() === "zh-CN";
  const a = scope.anchor;
  const kindLabel =
    a.targetKind === "work"
      ? zh
        ? "工作"
        : "Work"
      : a.targetKind === "worktree"
        ? zh
          ? "工作树"
          : "Worktree"
        : a.targetKind === "document"
          ? zh
            ? "文档"
            : "Document"
          : a.targetKind === "session"
            ? zh
              ? "私聊"
              : "Direct chat"
            : a.targetKind === "workspace"
              ? zh
                ? "工作区"
                : "Workspace"
              : zh
                ? "房间"
                : "Room";
  // CODEX-UX-C162 & ux-check: Keep visible chip and hover tooltip human-readable; never expose
  // internal policyEpoch, raw work/session IDs, or storage targetRef handles (`output:`, `input:`,
  // `audit:`, `wt-file:`, `wt_...`, UUIDs). `a.label` already carries the clean filename/title/branch.
  const revLabel =
    a.workRevision !== undefined && a.workRevision > 1 ? (zh ? `修订 ${a.workRevision}` : `rev ${a.workRevision}`) : "";
  const parts = [`${kindLabel}: ${a.label}`, revLabel].filter(Boolean);
  const fullTitle = parts.join(" · ");
  asideAnchorEl.dataset.anchorTarget = a.workId ?? a.roomId ?? a.sessionId ?? "";
  asideAnchorEl.dataset.anchorKind = a.targetKind;
  asideAnchorEl.dataset.anchorRevision = a.workRevision !== undefined ? String(a.workRevision) : "";
  asideAnchorEl.dataset.anchorEpoch = a.policyEpoch !== undefined ? String(a.policyEpoch) : "";
  if (a.targetRef) asideAnchorEl.dataset.anchorRef = a.targetRef;
  else delete asideAnchorEl.dataset.anchorRef;
  asideAnchorEl.dataset.asideScopeKey = scope.key;
  const resetLabel = zh ? "切回当前房间" : "Reset to current room";
  setHtml(
    asideAnchorEl,
    `<span class="aside-anchor-text" title="${h(fullTitle)}">${h(parts.join(" · "))}</span>` +
      (asideAnchor
        ? `<button type="button" class="aside-anchor-reset" data-aside-reset-anchor title="${resetLabel}" aria-label="${resetLabel}">×</button>`
        : ""),
  );
  const reset = asideAnchorEl.querySelector<HTMLButtonElement>("[data-aside-reset-anchor]");
  if (reset) {
    reset.onclick = () => {
      setAsideAnchor(null, false);
    };
  }
}

function driftLabel(reason: string, zh: boolean): string {
  const map: Record<string, [string, string]> = {
    work_revision_changed: ["Work revision changed since opening", "工作修订已更新"],
    work_state_changed: ["Work state changed since asking", "工作状态已变化"],
    work_unavailable: ["Work is no longer accessible", "工作已不可访问或已撤权"],
    policy_epoch_changed: ["Room permissions or trust settings changed", "房间权限或信任边界已变更"],
    cross_store_epoch_changed: ["Permissions changed while reading", "读取期间权限发生变更"],
    work_not_active: ["Work is no longer active", "工作已非进行状态"],
  };
  return map[reason]?.[zh ? 1 : 0] ?? reason.replaceAll("_", " ");
}

function cleanAsideExcerpt(raw: string | undefined, zh: boolean): string {
  return formatReadableExcerpt(raw, zh, 220);
}

function formatAsideSummary(res: AsideResponse, zh: boolean, uniqueCitations: readonly GroupedAsideCitation[]): string {
  const lines: string[] = [];
  const originalCitations = uniqueCitations.filter(
    (c): c is Exclude<GroupedAsideCitation, { kind: "message" }> =>
      c.kind === "work_output" || c.kind === "work_input",
  );
  const topOriginal = originalCitations[0];
  const secondOriginal = originalCitations.find((c) => c.ref !== topOriginal?.ref && c.name !== topOriginal?.name);
  // ux-check & ux-check: Lead immediately with a direct grounded conclusion, original excerpt, and accurate unique source count.
  if (topOriginal) {
    const topName = humanizeDeliverableName(topOriginal.name, zh);
    const secondName = secondOriginal ? humanizeDeliverableName(secondOriginal.name, zh) : "";
    const topExcerpt = cleanAsideExcerpt(topOriginal.excerpt, zh);
    const secondExcerpt = cleanAsideExcerpt(secondOriginal?.excerpt, zh);
    if (zh) {
      lines.push(
        topExcerpt
          ? `结论与原件依据：在授权原件「${topName}」正文中找到直接相关内容——「${topExcerpt}」。`
          : `结论与原件依据：已在授权原件「${topName}」中定位到相关记录。`,
      );
      if (secondExcerpt) {
        lines.push(`补充原件「${secondName}」：「${secondExcerpt}」。`);
      }
    } else {
      lines.push(
        topExcerpt
          ? `Direct finding from authorized original “${topName}”: “${topExcerpt}”.`
          : `Direct match found in authorized original “${topName}”.`,
      );
      if (secondExcerpt) {
        lines.push(`Also in “${secondName}”: “${secondExcerpt}”.`);
      }
    }
  } else if (uniqueCitations.length > 0) {
    lines.push(
      zh
        ? "边界说明：当前仅在房间消息中命中相关记录，绑定原件正文中未检索到直接对应内容；建议打开原件人工复核。"
        : "Scope boundary: matched room messages only; no matching lines were found in bound original files — open the originals to verify.",
    );
  }
  if (res.workState) {
    const ws = res.workState;
    const stateText = workProgressLabel(ws.state);
    const openCR = ws.steps.reduce((acc, s) => acc + s.openChangeRequests, 0);
    const gaps = ws.steps.filter((s) => s.hasReviewGap).length;
    if (zh) {
      const revPart = ws.revision > 1 ? `修订 ${ws.revision}，` : "";
      lines.push(
        `当前状态：${stateText}（${revPart}共 ${ws.steps.length} 个可见步骤${openCR ? `，${openCR} 项待修改意见` : ""}${gaps ? `，${gaps} 项证据缺口` : ""}）。`,
      );
    } else {
      const revPart = ws.revision > 1 ? `rev ${ws.revision}, ` : "";
      const stepsLabel = `${ws.steps.length} visible ${ws.steps.length === 1 ? "step" : "steps"}`;
      const crLabel = openCR ? `, ${openCR} open ${openCR === 1 ? "change request" : "change requests"}` : "";
      const gapLabel = gaps ? `, ${gaps} ${gaps === 1 ? "review gap" : "review gaps"}` : "";
      lines.push(`Status: ${stateText} (${revPart}${stepsLabel}${crLabel}${gapLabel}).`);
    }
  }
  if (uniqueCitations.length > 0) {
    lines.push(
      zh
        ? `限制说明：仅基于当前授权范围内的 ${uniqueCitations.length} 份授权来源做只读检索引述，不执行代码，也不改写主线。`
        : `Limit: read-only retrieval over ${uniqueCitations.length} authorized ${uniqueCitations.length === 1 ? "source" : "sources"}; no code was executed and the main thread was untouched.`,
    );
  } else {
    lines.push(
      zh
        ? "当前授权范围内的原件正文与房间记录均未命中与问题直接相关的依据，已自动省略无关内容。"
        : "No directly relevant authorized originals or room messages matched this question; unrelated context was omitted.",
    );
  }
  return lines.join("\n");
}

function isDispatchAsideCitation(c: GroupedAsideCitation): boolean {
  if (c.kind !== "message") return false;
  const vm = ui.model?.messages.find((m) => m.id === c.messageId);
  return Boolean(vm?.assignment) || /^Work\s+[a-zA-Z0-9_-]{8,}\s+·\s+step\s+/.test(c.excerpt);
}

function renderAsideCitationCard(
  c: GroupedAsideCitation,
  idx: number,
  zh: boolean,
  disabledAttr: string,
  roleLabel: (role: WorkbenchStepRole) => string,
): string {
  if (c.kind === "message") {
    const vm = ui.model?.messages.find((m) => m.id === c.messageId);
    const isWorkDispatch = isDispatchAsideCitation(c);
    const cleanMsgExcerpt = formatReadableExcerpt(c.excerpt, zh, 220) || stripPlainMarkdown(c.excerpt);
    const bodyMarkup = isWorkDispatch
      ? `<p>${h(vm?.assignment ? (vm.assignment.title ? `${vm.text} · ${vm.assignment.title}` : vm.text) : zh ? "工作派发通知" : "Work dispatch notice")}</p><details class="tech-details"><summary>${zh ? "原始派发记录" : "Raw dispatch record"}</summary><p>${h(c.excerpt)}</p></details>`
      : `<p>${h(cleanMsgExcerpt || c.excerpt)}</p>`;
    const senderLabel = isWorkDispatch && !ui.model?.sessionByParticipant.has(c.senderId) && !session(c.senderId)
      ? zh ? "工作派发通知" : "Keelbay Work"
      : senderName(c.senderId);
    return `<article class="aside-cite-card"><div class="aside-cite-head"><b>${h(senderLabel)}</b><small>v${c.revision}</small></div>${bodyMarkup}<button type="button" class="text-button" data-aside-cite-msg="${h(c.messageId)}"${disabledAttr}>${zh ? "查看消息详情 ↗" : "Inspect message ↗"}</button></article>`;
  }
  const displayName = humanizeDeliverableName(c.name, zh);
  const uniqueRoleNames = [...new Set(c.mergedRoles.map((r) => r.role))];
  const roleChipsHtml = uniqueRoleNames
    .map((r) => `<span class="dlv-role-badge" data-role="${h(r)}">${h(roleLabel(r))}</span>`)
    .join("");
  const cleanOriginalExcerpt = formatReadableExcerpt(c.excerpt, zh, 240) || stripPlainMarkdown(c.excerpt);
  return `<article class="aside-cite-card" data-aside-cite-ref="${h(c.ref)}" data-aside-cite-roles="${h(uniqueRoleNames.join(","))}"><div class="aside-cite-head"><b title="${h(c.name)}">${h(displayName)}</b><small title="SHA-256 ${h(c.contentHash)}">${formatBytes(c.byteSize)}</small></div>${cleanOriginalExcerpt ? `<p class="aside-cite-excerpt">${h(cleanOriginalExcerpt)}</p>` : ""}<div class="aside-cite-foot"><span class="dlv-role-badges">${roleChipsHtml}</span>${c.openArgs ? `<button type="button" class="text-button" data-aside-cite-open="${idx}"${disabledAttr}>${zh ? "在阅读标签打开原件 ↗" : "Open original in Reader ↗"}</button>` : ""}</div></article>`;
}

function shortSuggestedActionLabel(act: AsideSuggestedAction, res: AsideResponse, zh: boolean): string {
  if (act.kind === "verify_drift") return zh ? "核对最新状态" : "Review latest state";
  if (act.kind === "inspect_work") return zh ? "查看工作" : "View work";
  if (act.kind === "open_original") {
    const match = res.citations.find((c) => c.kind !== "message" && c.ref === act.ref);
    const name = match && match.kind !== "message" ? match.name : "";
    const shortName = name.length > 22 ? `${name.slice(0, 19)}…` : name;
    return shortName ? (zh ? `打开原件：${shortName}` : `Open ${shortName}`) : zh ? "打开原件" : "Open original";
  }
  return zh ? "查看详情" : "Inspect";
}

async function submitAside(refreshAnchor = false) {
  if (!asideInputEl || !asideSubmitEl || !asideErrorEl) return;
  const scope = currentAsideScope();
  const zh = language() === "zh-CN";
  if (!isAsideScopeQueryable(scope.anchor)) {
    scope.error = zh ? "请先选择一个房间或工作，再发起只读旁问。" : "Select a room or work first to ask aside.";
    renderAsideScope(scope, false);
    return;
  }
  const question = (asideInputEl.value || scope.draft).trim();
  if (!question) {
    scope.error = zh ? "请输入要旁问的问题。" : "Enter a question first.";
    renderAsideScope(scope, false);
    asideInputEl.focus();
    return;
  }

  scope.draft = question;
  asideAbort?.abort();
  const controller = new AbortController();
  asideAbort = controller;
  const reqSeq = ++asideReqSeq;
  const reqScopeKey = scope.key;
  const reqInstance = ui.snapshot?.cursor?.instance ?? "";

  scope.loading = true;
  scope.error = "";
  renderAsideScope(scope, false);

  const liveEpoch = currentPolicyEpoch();
  const expectedPolicyEpoch = refreshAnchor
    ? liveEpoch
    : scope.anchor.policyEpoch !== undefined
      ? scope.anchor.policyEpoch
      : liveEpoch;
  const expectedWorkRevision = refreshAnchor ? undefined : scope.anchor.workRevision;

  try {
    const res = await api.asideAsk(
      {
        question,
        ...(scope.anchor.roomId ? { roomId: scope.anchor.roomId } : {}),
        ...(scope.anchor.workId ? { workId: scope.anchor.workId } : {}),
        ...(expectedWorkRevision !== undefined ? { expectedWorkRevision } : {}),
        ...(expectedPolicyEpoch !== undefined ? { expectedPolicyEpoch } : {}),
      },
      controller.signal,
    );
    // Strict out-of-order & disconnect guard (`contract-check`): never apply stale/cross-room responses!
    if (
      reqSeq !== asideReqSeq ||
      !ui.connected ||
      (reqInstance && ui.snapshot?.cursor?.instance !== reqInstance) ||
      activeAsideScopeKey !== reqScopeKey
    ) {
      return;
    }
    scope.loading = false;
    scope.anchor.policyEpoch = res.anchor.policyEpoch;
    if (res.anchor.workRevision !== undefined) scope.anchor.workRevision = res.anchor.workRevision;
    // If live policyEpoch ALREADY moved ahead while this request was in flight, discard response object immediately!
    const afterEpoch = currentPolicyEpoch();
    if (afterEpoch !== undefined && afterEpoch !== res.anchor.policyEpoch) {
      scope.response = null;
      scope.staleReason = "policy_epoch_changed";
      scope.scrubbed = true;
    } else {
      scope.response = res;
      scope.staleReason = undefined;
      scope.scrubbed = false;
    }
    renderAsideScope(scope, false);
  } catch (err) {
    if ((err as Error)?.name === "AbortError") return;
    if (reqSeq !== asideReqSeq || activeAsideScopeKey !== reqScopeKey) return;
    scope.loading = false;
    scope.error = err instanceof Error ? err.message : String(err);
    renderAsideScope(scope, false);
  }
}

function renderAsideResult(scope = currentAsideScope()) {
  if (!asideResultEl) return;
  const zh = language() === "zh-CN";

  // Check scrubbed FIRST — on policyEpoch/revocation invalidation, `scope.response` has already been released (`null`)!
  if (scope.scrubbed) {
    const reasonText = driftLabel(scope.staleReason ?? "policy_epoch_changed", zh);
    setHtml(
      asideResultEl,
      `<div class="aside-stale-card" role="status" data-aside-stale="true" data-aside-scrubbed="true">
        <strong>${zh ? "旁问结果已失效并收起" : "Aside answer expired and cleared"}</strong>
        <p>${h(reasonText)}${zh ? "。为避免显示已撤权或过期内容，旧答复与引用已自动收起并清理，可手动重新旁问核对当前权限下的最新状态。" : ". Prior answer, citations, and actions were cleared to avoid showing stale or revoked content. Re-ask manually to check under current permissions."}</p>
        <div class="aside-suggested">
          <button type="button" class="button secondary aside-suggest-btn" data-aside-reask>${zh ? "按当前权限重新旁问" : "Re-ask under current permissions"}</button>
        </div>
      </div>`,
    );
    const reask = asideResultEl.querySelector<HTMLButtonElement>("[data-aside-reask]");
    if (reask) {
      reask.onclick = () => {
        scope.staleReason = undefined;
        scope.scrubbed = false;
        scope.response = null;
        scope.anchor.policyEpoch = currentPolicyEpoch();
        void submitAside(true);
      };
    }
    return;
  }

  if (!isAsideScopeQueryable(scope.anchor)) {
    setHtml(
      asideResultEl,
      `<div class="aside-scope-notice" data-aside-unscoped="true"><p class="inspector-caption">${
        scope.anchor.targetKind === "session"
          ? zh
            ? "只读旁问当前按房间或工作检索，暂未接入私聊记录。请先选择左侧房间或具体工作再旁问（本私聊草稿独立保存，不会串到其他会话）。"
            : "Read-only Ask aside queries a specific room or work (direct-chat messages aren't searched here). Select a room or work first to ask aside; your draft stays isolated to this session."
          : zh
            ? "请先从左侧选择一个房间或具体工作，再使用只读旁问。"
            : "Select a room or work from the sidebar first to use read-only Ask aside."
      }</p></div>`,
    );
    return;
  }

  const res = scope.response;
  if (!res) {
    setHtml(
      asideResultEl,
      `<p class="inspector-caption">${zh ? "旁问只读取你当前有权访问的交付、原件与房间消息，绝不中断或改写正在运行的工作。" : "Ask aside reads only your currently authorized work, originals, and room messages. It never interrupts or mutates active work."}</p>`,
    );
    return;
  }

  const isStale = Boolean(scope.staleReason);
  const anchorSummary = [
    res.anchor.workRevision !== undefined && res.anchor.workRevision > 1
      ? zh
        ? `修订 ${res.anchor.workRevision}`
        : `Revision ${res.anchor.workRevision}`
      : "",
    timeLabel(Date.parse(res.anchor.observedAt)),
  ]
    .filter(Boolean)
    .join(" · ");
  const techDetailsHtml = `<details class="tech-details"><summary>${tr("Technical details")}</summary><dl>${[
    res.anchor.workId ? [zh ? "工作标识" : "Work reference", res.anchor.workId] : null,
    res.anchor.roomId ? [zh ? "房间标识" : "Room reference", res.anchor.roomId] : null,
    [zh ? "权限版本" : "Access version", String(res.anchor.policyEpoch)],
    [zh ? "记录时间" : "Observed at", res.anchor.observedAt],
    [zh ? "原始摘要" : "Raw summary", res.answerSummary],
  ]
    .filter((x): x is [string, string] => Boolean(x))
    .map(([k, v]) => `<div><dt>${h(k)}</dt><dd>${h(v)}</dd></div>`)
    .join("")}</dl></details>`;

  const allDriftReasons = [...res.driftReasons, ...(scope.staleReason ? [scope.staleReason] : [])];
  const uniqueDrift = [...new Set(allDriftReasons)];
  const driftBanner =
    res.needsVerification || isStale
      ? `<div class="decision-warning" role="status" data-aside-drift${isStale ? ' data-aside-stale="true"' : ""}><strong>${isStale ? (zh ? "已过期 · 原操作已禁用" : "Outdated · Prior actions disabled") : zh ? "待核对 · 上下文已变化" : "Needs verification · Context drifted"}</strong><p>${h(uniqueDrift.map((r) => driftLabel(r, zh)).join(zh ? "；" : "; "))}</p>${isStale ? `<button type="button" class="button secondary aside-suggest-btn" data-aside-reask>${zh ? "重新旁问核对最新状态" : "Re-ask for latest state"}</button>` : ""}</div>`
      : "";
  const omittedBanner =
    res.omittedUnauthorizedCount > 0
      ? `<p class="inspector-caption" data-aside-omitted>${zh ? `已按当前权限省略 ${res.omittedUnauthorizedCount} 条未授权记录（不展示标题或正文）。` : `${res.omittedUnauthorizedCount} unauthorized ${res.omittedUnauthorizedCount === 1 ? "item" : "items"} omitted without disclosing titles.`}</p>`
      : "";

  const disabledAttr = isStale ? " disabled" : "";
  // ux-check + C75: Deduplicate citations strictly by immutable `(workId, ref, contentHash)` and separate
  // work dispatch notices into a collapsed secondary drawer when primary originals/messages are already grounded.
  const uniqueCitations = groupAsideCitations(res.citations);
  const primaryEntries: Array<{ c: GroupedAsideCitation; idx: number }> = [];
  const dispatchEntries: Array<{ c: GroupedAsideCitation; idx: number }> = [];
  uniqueCitations.forEach((c, idx) => {
    if (isDispatchAsideCitation(c)) dispatchEntries.push({ c, idx });
    else primaryEntries.push({ c, idx });
  });
  const shownPrimary = primaryEntries.length > 0 ? primaryEntries : dispatchEntries;
  const foldedDispatches = primaryEntries.length > 0 ? dispatchEntries : [];
  const summaryCitations = shownPrimary.map((x) => x.c);
  const roleLabel = (role: WorkbenchStepRole) =>
    role === "impl" ? (zh ? "实现" : "Impl") : role === "review" ? (zh ? "复核" : "Review") : zh ? "步骤" : "Step";
  const citationHtml = shownPrimary.length
    ? `<section class="aside-citations"><h4>${zh ? "引用证据" : "Grounded citations"} (${shownPrimary.length})</h4>` +
      shownPrimary.map(({ c, idx }) => renderAsideCitationCard(c, idx, zh, disabledAttr, roleLabel)).join("") +
      (foldedDispatches.length
        ? `<details class="aside-dispatch-notices tech-details" data-aside-dispatch-notices><summary>${zh ? `相关工作派发通知 (${foldedDispatches.length})` : `Related work dispatch notices (${foldedDispatches.length})`}</summary>${foldedDispatches
            .map(({ c, idx }) => renderAsideCitationCard(c, idx, zh, disabledAttr, roleLabel))
            .join("")}</details>`
        : "") +
      `</section>`
    : `<p class="inspector-caption">${zh ? "当前授权范围内未命中直接引用。" : "No direct citations matched in current authorized scope."}</p>`;

  const actionsHtml = res.suggestedActions.length
    ? `<div class="aside-suggested">${res.suggestedActions
        .map(
          (act, i) =>
            `<button type="button" class="button secondary aside-suggest-btn" data-aside-suggest="${i}" title="${h(act.label)}"${disabledAttr}>${h(shortSuggestedActionLabel(act, res, zh))}</button>`,
        )
        .join("")}</div>`
    : "";

  setHtml(
    asideResultEl,
    `<div class="aside-answer-card" data-aside-readonly="true" data-aside-side-effects="${h(res.sideEffects)}" data-aside-scope-key="${h(scope.key)}">
      <div class="aside-answer-meta"><small>${h(anchorSummary)}</small></div>
      ${driftBanner}
      <div class="aside-answer-body">${h(formatAsideSummary(res, zh, summaryCitations))}</div>
      ${omittedBanner}
      ${citationHtml}
      ${actionsHtml}
      ${techDetailsHtml}
    </div>`,
  );

  const reask = asideResultEl.querySelector<HTMLButtonElement>("[data-aside-reask]");
  if (reask) {
    reask.onclick = () => {
      scope.staleReason = undefined;
      scope.anchor.policyEpoch = currentPolicyEpoch();
      void submitAside(true);
    };
  }
  for (const btn of asideResultEl.querySelectorAll<HTMLButtonElement>("[data-aside-cite-msg]")) {
    btn.onclick = () => {
      if (scope.staleReason || scope.scrubbed) return;
      const mid = btn.dataset.asideCiteMsg!;
      onInspectMsg?.(mid);
    };
  }
  for (const btn of asideResultEl.querySelectorAll<HTMLButtonElement>("[data-aside-cite-open]")) {
    btn.onclick = () => {
      if (scope.staleReason || scope.scrubbed) return;
      const c = uniqueCitations[Number(btn.dataset.asideCiteOpen)] as Exclude<GroupedAsideCitation, { kind: "message" }> | undefined;
      if (!c?.openArgs) return;
      void openWorkOriginalTab({
        workId: c.openArgs.workId,
        attemptId: c.openArgs.attemptId,
        ref: c.openArgs.ref,
        name: c.name,
        byteSize: c.byteSize,
        contentHash: c.contentHash,
        returnAnchor: { focusEl: btn, scrollEl: asideHostEl, scrollTop: asideHostEl?.scrollTop ?? 0 },
      });
    };
  }
  for (const btn of asideResultEl.querySelectorAll<HTMLButtonElement>("[data-aside-suggest]")) {
    btn.onclick = () => {
      if (scope.staleReason || scope.scrubbed) return;
      const act = res.suggestedActions[Number(btn.dataset.asideSuggest)];
      if (!act) return;
      if (act.kind === "inspect_work" && res.anchor.workId) {
        onNavigateWork?.(res.anchor.workId, act.ref);
      } else if (act.kind === "open_original" && act.ref) {
        const match = res.citations.find((c) => c.kind !== "message" && c.ref === act.ref) as
          | Extract<AsideCitation, { kind: "work_input" | "work_output" }>
          | undefined;
        if (match?.openArgs) {
          void openWorkOriginalTab({
            workId: match.openArgs.workId,
            attemptId: match.openArgs.attemptId,
            ref: match.openArgs.ref,
            name: match.name,
            byteSize: match.byteSize,
            contentHash: match.contentHash,
          });
        }
      } else if (act.kind === "verify_drift" && res.anchor.workId) {
        onNavigateWork?.(res.anchor.workId);
      }
    };
  }
}

// ── Multi-Tab Local Authorized Document / Diff / Artifact / Study / PDF Reader ──

function disposeTabResources(tab: ReaderTab) {
  tab.diffHandle?.dispose();
  tab.diffHandle = undefined;
  if (tab.mediaBlobUrl) {
    URL.revokeObjectURL(tab.mediaBlobUrl);
    tab.mediaBlobUrl = undefined;
  }
  if (tab.downloadUrl && tab.downloadUrl.startsWith("blob:")) {
    URL.revokeObjectURL(tab.downloadUrl);
    tab.downloadUrl = undefined;
  }
  tab.rawBytes = undefined;
}

function setActiveTab(id: string, syncUrl = true) {
  activeTabId = id;
  ui.activeReaderTab = id;
  if (syncUrl) syncUrlFromState("replace");
}

function enforceTabCap() {
  while (tabs.size > MAX_READER_TABS) {
    const oldestKey = [...tabs.keys()].find((k) => k !== activeTabId);
    if (!oldestKey) break;
    const old = tabs.get(oldestKey)!;
    disposeTabResources(old);
    tabs.delete(oldestKey);
  }
}

export async function openArtifactTab(artifactId: string, match?: SourceMatch, returnAnchor?: ReturnAnchor) {
  const artifact = model().artifacts.find((a) => a.id === artifactId);
  if (!artifact) {
    const id = `artifact:${artifactId}`;
    const revokedTab: ReaderTab = {
      id,
      title: language() === "zh-CN" ? "内容不可用" : "Unavailable",
      badge: "—",
      viewerKind: "text",
      source: { kind: "artifact", artifactId },
      revoked: true,
      loading: false,
      scrollTop: 0,
      renderSeq: 1,
    };
    tabs.set(id, revokedTab);
    setActiveTab("", true);
    activeTabId = id;
    setRightTab("reader", true);
    toast(tr("Original unavailable"), "error");
    return;
  }
  const { kind, label } = kindBadge(artifact);
  const id = `artifact:${artifactId}`;
  const existing = tabs.get(id);
  if (existing && !existing.revoked && !match) {
    setActiveTab(id, true);
    if (returnAnchor) existing.returnAnchor = returnAnchor;
    setRightTab("reader", true);
    return;
  }
  if (existing) disposeTabResources(existing);
  const tab: ReaderTab = {
    id,
    title: artifact.originalName,
    badge: label,
    viewerKind: kind,
    viewMode: match ? "source" : undefined,
    source: { kind: "artifact", artifactId, match },
    openedPolicyEpoch: currentPolicyEpoch(),
    revoked: false,
    loading: true,
    downloadName: artifact.originalName,
    downloadUrl: api.artifactUrl(artifact.id),
    scrollTop: 0,
    returnAnchor,
    renderSeq: (existing?.renderSeq ?? 0) + 1,
  };
  tabs.set(id, tab);
  setActiveTab(id, true);
  enforceTabCap();
  setRightTab("reader", true);

  const seq = tab.renderSeq;
  try {
    const res = await api.artifactContent(artifactId);
    const bytes = await res.arrayBuffer();
    if (tabs.get(id) !== tab || tab.renderSeq !== seq || tab.revoked) return;
    if (kind === "pdf" || kind === "image" || kind === "svg") {
      const mime = kind === "pdf" ? "application/pdf" : artifact.mime || "application/octet-stream";
      tab.mediaBlobUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
    } else if (kind === "xlsx") {
      tab.rawBytes = bytes;
    } else if (kind !== "binary") {
      const { decodeSource } = await import("./viewer/source.js");
      tab.text = decodeSource(bytes);
      if (kind === "text" && tab.text.includes("\u0000")) {
        tab.viewerKind = "binary";
        tab.text = undefined;
      }
    }
    tab.loading = false;
    if (activeTabId === id && ui.rightTab === "reader") renderActiveReaderTab();
  } catch (err) {
    if (tabs.get(id) !== tab || tab.renderSeq !== seq) return;
    tab.loading = false;
    const msg = err instanceof Error ? err.message : String(err);
    if (/403|404|revoked|unavailable|missing/i.test(msg)) {
      collapseRevokedTab(tab);
    } else {
      tab.error = msg;
      if (activeTabId === id) renderActiveReaderTab();
    }
  }
}

export async function openWorkFileTab(source: {
  workId?: string;
  name: string;
  byteSize: number;
  mime: string;
  caption: string;
  match?: SourceMatch;
  manifest?: string[];
  anchor: HTMLElement;
  load(active: () => boolean): Promise<{ blob: Blob; name: string }>;
}) {
  const { kind: rawKind, label } = source.manifest
    ? { kind: "diff" as const, label: "DIFF" }
    : kindBadge({ originalName: source.name, mime: source.mime, byteSize: source.byteSize });
  const kind = rawKind === "html" || rawKind === "svg" ? "code" : rawKind;
  const id = `workfile:${source.workId ?? "anon"}:${source.name}:${source.byteSize}`;
  const existing = tabs.get(id);
  if (existing) disposeTabResources(existing);
  const tab: ReaderTab = {
    id,
    title: source.name,
    badge: label,
    viewerKind: kind,
    viewMode: source.match ? "source" : undefined,
    source: {
      kind: "custom_work_file",
      workId: source.workId,
      name: source.name,
      mime: source.mime,
      byteSize: source.byteSize,
      caption: source.caption,
      match: source.match,
      manifest: source.manifest,
    },
    openedPolicyEpoch: currentPolicyEpoch(),
    workId: source.workId,
    revoked: false,
    loading: true,
    downloadName: source.name,
    scrollTop: 0,
    renderSeq: (existing?.renderSeq ?? 0) + 1,
  };
  tabs.set(id, tab);
  setActiveTab(id, false);
  enforceTabCap();
  setRightTab("reader", true);

  const seq = tab.renderSeq;
  const active = () => tabs.get(id) === tab && tab.renderSeq === seq && !tab.revoked;
  try {
    const original = await source.load(active);
    if (!active()) return;
    const blob = kind === "pdf" ? original.blob.slice(0, source.byteSize, "application/pdf") : original.blob;
    tab.downloadName = original.name;
    tab.downloadUrl = URL.createObjectURL(blob);
    if (kind === "pdf" || kind === "image") {
      tab.mediaBlobUrl = URL.createObjectURL(blob);
    } else if (kind === "xlsx") {
      tab.rawBytes = await original.blob.arrayBuffer();
    } else if (kind !== "binary") {
      const { decodeSource } = await import("./viewer/source.js");
      tab.text = decodeSource(await original.blob.arrayBuffer());
    }
    tab.loading = false;
    if (activeTabId === id && ui.rightTab === "reader") renderActiveReaderTab();
  } catch (err) {
    if (!active()) return;
    tab.loading = false;
    const msg = err instanceof Error ? err.message : String(err);
    if (/403|404|revoked|unavailable|missing|denied/i.test(msg)) {
      collapseRevokedTab(tab);
    } else {
      tab.error = msg;
      if (activeTabId === id) renderActiveReaderTab();
    }
  }
}

/** Restore a URL-routed `?reader=` tab on reload/Back/Forward; fail-closed and scrub URL if revoked. */
export async function restoreReaderTabFromUrl(tabId: string) {
  if (!tabId) return;
  if (tabId.startsWith("artifact:")) {
    await openArtifactTab(tabId.slice("artifact:".length));
    return;
  }
  if (tabId.startsWith("worktree:")) {
    const wtId = tabId.slice("worktree:".length);
    try {
      const res = await api.worktrees();
      const wt = res.worktrees.find((w) => w.id === wtId && w.status !== "archived");
      if (!wt) throw new Error("worktree_unavailable");
      await openWorktreeDiffTab(wt.id, wt.branch);
    } catch {
      const id = `worktree:${wtId}`;
      tabs.set(id, {
        id,
        title: language() === "zh-CN" ? "内容不可用" : "Unavailable",
        badge: "—",
        viewerKind: "diff",
        source: { kind: "worktree_diff", worktreeId: wtId, branch: "" },
        revoked: true,
        loading: false,
        scrollTop: 0,
        renderSeq: 1,
      });
      setActiveTab("", true);
      activeTabId = id;
      setRightTab("reader", true);
      toast(tr("Original unavailable"), "error");
    }
    return;
  }
  if (tabs.has(tabId) && !tabs.get(tabId)!.revoked) {
    setActiveTab(tabId, false);
    setRightTab("reader", true);
  } else {
    setActiveTab("", true);
  }
}

export async function openWorkOriginalTab(input: {
  workId: string;
  attemptId?: string;
  stepId?: string;
  reviewedInputDigest?: string;
  ref: string;
  name: string;
  mime?: string;
  byteSize?: number;
  contentHash?: string;
  manifest?: string[];
  targetFile?: string;
  targetLine?: number;
  returnAnchor?: ReturnAnchor;
  onLoaded?: () => void;
}) {
  const { kind, label } = input.manifest
    ? { kind: "diff" as const, label: "DIFF" }
    : kindBadge({ originalName: input.name, mime: input.mime ?? "text/plain", byteSize: input.byteSize ?? 1024 });
  const id = `workorig:${input.workId}:${input.attemptId ?? input.stepId ?? "r"}:${input.ref}`;
  const existing = tabs.get(id);
  if (existing) disposeTabResources(existing);
  const tab: ReaderTab = {
    id,
    title: input.name,
    badge: label,
    viewerKind: kind,
    source: {
      kind: "work_original",
      workId: input.workId,
      attemptId: input.attemptId,
      stepId: input.stepId,
      reviewedInputDigest: input.reviewedInputDigest,
      ref: input.ref,
      name: input.name,
      mime: input.mime,
      byteSize: input.byteSize,
      contentHash: input.contentHash,
      manifest: input.manifest,
      targetFile: input.targetFile,
      targetLine: input.targetLine,
    },
    openedPolicyEpoch: currentPolicyEpoch(),
    workId: input.workId,
    revoked: false,
    loading: true,
    scrollTop: 0,
    returnAnchor: input.returnAnchor,
    renderSeq: (existing?.renderSeq ?? 0) + 1,
  };
  tabs.set(id, tab);
  activeTabId = id;
  enforceTabCap();
  setRightTab("reader", true);

  const seq = tab.renderSeq;
  try {
    const sourceArgs =
      input.stepId && input.reviewedInputDigest
        ? { workId: input.workId, stepId: input.stepId, reviewedInputDigest: input.reviewedInputDigest, ref: input.ref }
        : { workId: input.workId, attemptId: input.attemptId ?? "", ref: input.ref };
    // UX-B3-06: Only supply expected `{ name, byteSize }` when byteSize is actually known (file outputs);
    // never fabricate `byteSize: 0` for inline-text deliverables, which caused false "Version changed." aborts!
    const loaded = await readOriginal(
      sourceArgs,
      input.contentHash,
      () => tabs.get(id) === tab && tab.renderSeq === seq && !tab.revoked,
      input.byteSize !== undefined ? { name: input.name, byteSize: input.byteSize } : undefined,
    );
    if (tabs.get(id) !== tab || tab.renderSeq !== seq || tab.revoked) return;
    if (kind === "pdf" || kind === "image") {
      const blob = kind === "pdf" ? loaded.blob.slice(0, loaded.blob.size, "application/pdf") : loaded.blob;
      tab.mediaBlobUrl = URL.createObjectURL(blob);
    } else {
      const { decodeSource } = await import("./viewer/source.js");
      tab.text = decodeSource(await loaded.blob.arrayBuffer());
      // D3-2 Reader polish: auto-upgrade plain-text deliverables containing Markdown headings or tables
      // to rich rendered Markdown (keeping Source toggle one click away).
      if (tab.viewerKind === "text" && /^(?:#{1,4}\s+\S|\|.+\|\r?\n\|[-:| ]+\|)/m.test(tab.text)) {
        tab.viewerKind = "markdown";
        tab.badge = "MD";
        renderReaderTabs();
      }
    }
    tab.loading = false;
    input.onLoaded?.();
    if (activeTabId === id && ui.rightTab === "reader") renderActiveReaderTab();
  } catch (err) {
    if (tabs.get(id) !== tab || tab.renderSeq !== seq) return;
    tab.loading = false;
    const msg = err instanceof Error ? err.message : String(err);
    if (/403|404|revoked|unavailable|missing|denied/i.test(msg)) {
      collapseRevokedTab(tab);
    } else {
      tab.error = msg;
      if (activeTabId === id) renderActiveReaderTab();
    }
  }
}

export async function openWorktreeDiffTab(
  worktreeId: string,
  branch: string,
  targetFile?: string,
  targetLine?: number,
  returnAnchor?: ReturnAnchor,
) {
  const id = `worktree:${worktreeId}`;
  const existing = tabs.get(id);
  if (existing) disposeTabResources(existing);
  const tab: ReaderTab = {
    id,
    title: branch,
    badge: "DIFF",
    viewerKind: "diff",
    source: { kind: "worktree_diff", worktreeId, branch, targetFile, targetLine },
    openedPolicyEpoch: currentPolicyEpoch(),
    worktreeId,
    revoked: false,
    loading: true,
    scrollTop: 0,
    returnAnchor,
    renderSeq: (existing?.renderSeq ?? 0) + 1,
  };
  tabs.set(id, tab);
  setActiveTab(id, true);
  enforceTabCap();
  setRightTab("reader", true);

  const seq = tab.renderSeq;
  try {
    const report = await api.worktreeDiff(worktreeId);
    if (tabs.get(id) !== tab || tab.renderSeq !== seq || tab.revoked) return;
    tab.diffReport = report;
    tab.text = report.diff;
    tab.title = report.branch;
    tab.loading = false;
    if (activeTabId === id && ui.rightTab === "reader") renderActiveReaderTab();
  } catch (err) {
    if (tabs.get(id) !== tab || tab.renderSeq !== seq) return;
    tab.loading = false;
    tab.error = err instanceof Error ? err.message : String(err);
    if (activeTabId === id) renderActiveReaderTab();
  }
}

export function openDocumentTab(input: {
  key: string;
  title: string;
  kind: ViewerKind;
  text: string;
  caption?: string;
  workId?: string;
  workRevision?: number;
  worktreeId?: string;
  returnAnchor?: ReturnAnchor;
}) {
  const id = `doc:${input.key}`;
  const existing = tabs.get(id);
  if (existing) disposeTabResources(existing);
  const tab: ReaderTab = {
    id,
    title: input.title,
    badge: input.kind === "markdown" ? "MD" : input.kind.toUpperCase().slice(0, 4),
    viewerKind: input.kind,
    source: {
      kind: "document",
      docKind: input.kind,
      text: input.text,
      caption: input.caption,
      workId: input.workId,
      workRevision: input.workRevision,
      worktreeId: input.worktreeId,
    },
    openedPolicyEpoch: currentPolicyEpoch(),
    workId: input.workId,
    worktreeId: input.worktreeId,
    revoked: false,
    loading: false,
    text: input.text,
    scrollTop: 0,
    returnAnchor: input.returnAnchor,
    renderSeq: (existing?.renderSeq ?? 0) + 1,
  };
  tabs.set(id, tab);
  activeTabId = id;
  enforceTabCap();
  setRightTab("reader", true);
}

function collapseRevokedTab(tab: ReaderTab) {
  disposeTabResources(tab);
  tab.revoked = true;
  tab.loading = false;
  // Scrub title, body, AND source payload strings from JS heap so zero revoked material leaks (`L1-05`, `ui-check`).
  tab.title = language() === "zh-CN" ? "内容不可用" : "Unavailable";
  tab.text = undefined;
  tab.diffReport = undefined;
  tab.error = undefined;
  tab.returnAnchor = undefined;
  if (tab.source.kind === "document") {
    tab.source.text = "";
    tab.source.caption = undefined;
    tab.source.workId = undefined;
    tab.source.worktreeId = undefined;
  } else if (tab.source.kind === "work_original") {
    tab.source.name = "";
    tab.source.ref = "";
    tab.source.manifest = undefined;
  } else if (tab.source.kind === "worktree_diff") {
    tab.source.branch = "";
    tab.source.targetFile = undefined;
  } else if (tab.source.kind === "custom_work_file") {
    tab.source.name = "";
    tab.source.caption = "";
    tab.source.manifest = undefined;
    tab.source.match = undefined;
    tab.source.workId = undefined;
  }
  renderReaderTabs();
  if (activeTabId === tab.id) {
    ui.activeReaderTab = "";
    syncUrlFromState("replace");
    renderActiveReaderTab();
  }
}

export function closeReaderTab(id: string) {
  const tab = tabs.get(id);
  if (!tab) return;
  const ret = tab.returnAnchor;
  disposeTabResources(tab);
  tabs.delete(id);
  if (activeTabId === id) {
    const nextId = [...tabs.keys()].at(-1) ?? "";
    setActiveTab(nextId, true);
  }
  syncRightPaneLabels();
  renderReaderTabs();
  renderActiveReaderTab();
  if (ret) restoreReturnAnchor(ret);
}

export function restoreReturnAnchor(anchor: ReturnAnchor) {
  anchor.onReturn?.();
  if (anchor.scrollEl && anchor.scrollEl.isConnected && anchor.scrollTop !== undefined) {
    anchor.scrollEl.scrollTop = anchor.scrollTop;
  }
  if (anchor.focusEl && anchor.focusEl.isConnected) {
    anchor.focusEl.focus({ preventScroll: true });
  }
}

/** Revalidate all open reader tabs AND stored unmounted work drafts across ALL center views
 * (`#chatView`, `#deliveryView`, `#workspaceHome`, other Work) on snapshot/SSE/revocation updates
 * (<200ms collapse, zero title/body/heap residue, `ui-check` & `UX-B3-03`). */
export function revalidateReaderTabs(
  opts: {
    forceClearAll?: boolean;
    revokedWorkIds?: ReadonlySet<string>;
    changedWorkIds?: ReadonlySet<string>;
    activeWorktreeIds?: ReadonlySet<string>;
    removedWorktreeId?: string;
    policyEpoch?: number;
    checkWorktrees?: boolean;
  } = {},
) {
  if (opts.forceClearAll || !ui.connected || !ui.model) {
    for (const tab of tabs.values()) collapseRevokedTab(tab);
    return;
  }
  const artifactIds = new Set(model().artifacts.map((a) => a.id));
  const liveEpoch = opts.policyEpoch ?? currentPolicyEpoch();
  const epochAdvanced =
    liveEpoch !== undefined && lastRevalidatedEpoch !== undefined && liveEpoch > lastRevalidatedEpoch;
  if (liveEpoch !== undefined) lastRevalidatedEpoch = liveEpoch;
  const epochStaleFor = (tab: ReaderTab) =>
    epochAdvanced || (liveEpoch !== undefined && tab.openedPolicyEpoch !== undefined && liveEpoch > tab.openedPolicyEpoch);

  const worksToVerify = new Map<string, ReaderTab[]>();
  const worktreesToVerify: ReaderTab[] = [];

  for (const tab of tabs.values()) {
    if (tab.revoked) continue;
    if (tab.source.kind === "artifact") {
      if (!artifactIds.has(tab.source.artifactId)) collapseRevokedTab(tab);
      continue;
    }
    if (tab.source.kind === "worktree_diff") {
      const wtId = tab.worktreeId ?? tab.source.worktreeId;
      if (
        (opts.removedWorktreeId && wtId === opts.removedWorktreeId) ||
        (opts.activeWorktreeIds && !opts.activeWorktreeIds.has(wtId))
      ) {
        collapseRevokedTab(tab);
        continue;
      }
      if (opts.checkWorktrees || epochStaleFor(tab)) {
        worktreesToVerify.push(tab);
      }
      continue;
    }
    // Derived static document snapshots (Audit Markdown, wt-raw `.diff`) fail-closed synchronously
    // on policyEpoch drift, work revocation, or removed worktree (`UX-B3-03b` & `L1-05`).
    if (tab.source.kind === "document") {
      const wtId = tab.worktreeId ?? tab.source.worktreeId;
      const workId = tab.workId ?? tab.source.workId;
      const revokedWork = Boolean(workId && opts.revokedWorkIds?.has(workId));
      const removedWt = Boolean(
        wtId &&
          ((opts.removedWorktreeId && wtId === opts.removedWorktreeId) ||
            (opts.activeWorktreeIds && !opts.activeWorktreeIds.has(wtId))),
      );
      if (revokedWork || removedWt || epochStaleFor(tab)) {
        collapseRevokedTab(tab);
        if (revokedWork && workId) purgeWorkDraft(workId);
        continue;
      }
      if (wtId && opts.checkWorktrees) {
        worktreesToVerify.push(tab);
      }
      if (workId && opts.changedWorkIds?.has(workId)) {
        const list = worksToVerify.get(workId) ?? [];
        list.push(tab);
        worksToVerify.set(workId, list);
      }
      continue;
    }
    if (tab.source.kind === "custom_work_file") {
      const workId = tab.workId ?? tab.source.workId;
      const revokedWork = Boolean(workId && opts.revokedWorkIds?.has(workId));
      // Fail-closed synchronously on policyEpoch drift or work revocation (`D2V2-02`)
      // so custom work files (and their mediaBlobUrl / caption / manifest) never linger past revocation.
      if (revokedWork || epochStaleFor(tab)) {
        collapseRevokedTab(tab);
        if (revokedWork && workId) purgeWorkDraft(workId);
        continue;
      }
      if (workId && opts.changedWorkIds?.has(workId)) {
        const list = worksToVerify.get(workId) ?? [];
        list.push(tab);
        worksToVerify.set(workId, list);
      }
      continue;
    }
    const workId = tab.workId ?? (tab.source.kind === "work_original" ? tab.source.workId : undefined);
    if (workId && opts.revokedWorkIds?.has(workId)) {
      collapseRevokedTab(tab);
      purgeWorkDraft(workId);
      continue;
    }
    if (workId && (epochStaleFor(tab) || opts.changedWorkIds?.has(workId))) {
      const list = worksToVerify.get(workId) ?? [];
      list.push(tab);
      worksToVerify.set(workId, list);
    }
  }

  // Also verify any unmounted stored work drafts on policyEpoch drift so revoked drafts are purged promptly!
  if (epochAdvanced) {
    for (const draftWorkId of getStoredDraftWorkIds()) {
      if (!worksToVerify.has(draftWorkId)) worksToVerify.set(draftWorkId, []);
    }
  }

  if (!worksToVerify.size && !worktreesToVerify.length) return;

  if (worktreesToVerify.length) {
    const wtSeq = ++worktreeRevalidateSeq;
    void api
      .worktrees()
      .then((res) => {
        if (!ui.connected || wtSeq !== worktreeRevalidateSeq) return;
        const activeIds = new Set(res.worktrees.filter((w) => w.status !== "archived").map((w) => w.id));
        for (const tab of worktreesToVerify) {
          if (tab.revoked) continue;
          const wtId =
            tab.worktreeId ??
            (tab.source.kind === "worktree_diff" || tab.source.kind === "document" ? tab.source.worktreeId : "");
          if (!wtId || !activeIds.has(wtId)) {
            collapseRevokedTab(tab);
          } else if (liveEpoch !== undefined) {
            tab.openedPolicyEpoch = liveEpoch;
          }
        }
      })
      .catch(() => {
        // Fail-closed: if worktrees endpoint becomes inaccessible/unauthorized, collapse open worktree tabs!
        if (wtSeq !== worktreeRevalidateSeq) return;
        for (const tab of worktreesToVerify) {
          if (!tab.revoked) collapseRevokedTab(tab);
        }
      });
  }

  for (const [workId, workTabs] of worksToVerify) {
    void api
      .tool<Work>("work_get", { workId })
      .then((w) => {
        if (!ui.connected) return;
        // Collect all currently readable refs on this work (including pre-release & pending reports)
        // so withdrawn/folded originals collapse fail-closed without false positives.
        const availableRefs = new Set<string>();
        for (const a of w.attempts ?? []) {
          for (const it of a.items ?? []) {
            if (it.sharedVersion?.status !== "unavailable") availableRefs.add(it.ref);
          }
          for (const inp of a.inputs ?? []) {
            if (inp.sharedVersion?.status !== "unavailable") availableRefs.add(inp.ref);
          }
        }
        for (const s of w.steps ?? []) {
          for (const it of s.attempt?.items ?? []) {
            if (it.sharedVersion?.status !== "unavailable") availableRefs.add(it.ref);
          }
          for (const inp of s.attempt?.inputs ?? []) {
            if (inp.sharedVersion?.status !== "unavailable") availableRefs.add(inp.ref);
          }
          for (const inp of s.release?.inputs ?? []) {
            if (inp.sharedVersion?.status !== "unavailable") availableRefs.add(inp.ref);
          }
          for (const rep of s.pendingReports ?? []) {
            if (rep.sharedVersion?.status !== "unavailable") availableRefs.add(rep.ref);
          }
        }
        for (const tab of workTabs) {
          if (tab.revoked) continue;
          if (tab.source.kind === "document") {
            const docStale =
              w.control === "cancelled" ||
              (tab.source.workRevision !== undefined && w.revision !== tab.source.workRevision) ||
              (liveEpoch !== undefined && tab.openedPolicyEpoch !== undefined && liveEpoch > tab.openedPolicyEpoch);
            if (docStale) {
              collapseRevokedTab(tab);
            } else if (liveEpoch !== undefined) {
              tab.openedPolicyEpoch = liveEpoch;
            }
          } else if (tab.source.kind === "custom_work_file") {
            if (w.control === "cancelled") {
              collapseRevokedTab(tab);
            } else if (liveEpoch !== undefined) {
              tab.openedPolicyEpoch = liveEpoch;
            }
          } else if (tab.source.kind === "work_original" && (w.control === "cancelled" || (tab.source.ref && !availableRefs.has(tab.source.ref)))) {
            collapseRevokedTab(tab);
          } else if (liveEpoch !== undefined) {
            tab.openedPolicyEpoch = liveEpoch;
          }
        }
      })
      .catch(() => {
        // Fail-closed on 403/404/revoked/unavailable: collapse all tabs & purge unmounted drafts for this work!
        purgeWorkDraft(workId);
        for (const tab of workTabs) {
          if (!tab.revoked) collapseRevokedTab(tab);
        }
      });
  }
}

/** Wipe all transient workbench state on disconnect / unpair / restart (`setOffline` & `contract-check`). */
export function reRenderRightPaneOnLanguageChange() {
  if (!shellMounted) return;
  syncRightPaneLabels();
  renderAsideAnchor();
  renderReaderTabs();
  if (ui.rightTab === "reader") {
    renderActiveReaderTab();
  } else if (ui.rightTab === "aside") {
    const scope = currentAsideScope();
    renderAsideScope(scope, document.activeElement !== asideInputEl);
  }
}

export function clearRightWorkbenchOnOffline() {
  closeQueryPreviewPane({ keepDrawer: true });
  openedInspectorForPreview = false;
  if (queryPaneEl) {
    for (const id of ["#queryDescLabel", "#queryNotifyLabel", "#queryNotifyValue", "#queryMaterialsLabel", "#queryMaterialsValue", "#queryRawSummary", "#queryEyebrow", "#queryFooter"]) {
      const el = queryPaneEl.querySelector<HTMLElement>(id);
      if (el) el.textContent = "";
    }
    for (const id of ["#queryNotifyRow", "#queryMaterialsRow", "#queryFooter"]) {
      const el = queryPaneEl.querySelector<HTMLElement>(id);
      if (el) el.hidden = true;
    }
    const rawDetails = queryPaneEl.querySelector<HTMLDetailsElement>("#queryRawDetails");
    if (rawDetails) rawDetails.open = false;
  }
  asideAbort?.abort();
  asideAbort = null;
  asideReqSeq += 1;
  asideScopes.clear();
  asideAnchor = null;
  activeAsideScopeKey = "";
  lastKnownInstance = "";
  lastRevalidatedEpoch = undefined;
  worktreeRevalidateSeq += 1;
  for (const tab of tabs.values()) disposeTabResources(tab);
  tabs.clear();
  activeTabId = "";
  ui.activeReaderTab = "";
  if (asideInputEl) asideInputEl.value = "";
  if (asideErrorEl) {
    asideErrorEl.hidden = true;
    asideErrorEl.textContent = "";
  }
  if (readerTabListEl) readerTabListEl.replaceChildren();
  if (readerMetaEl) {
    clearHtmlCache(readerMetaEl);
    readerMetaEl.replaceChildren();
  }
  if (readerBodyEl) {
    clearHtmlCache(readerBodyEl);
    readerBodyEl.replaceChildren();
  }
  if (asideResultEl) setHtml(asideResultEl, "");
  if (asideAnchorEl) {
    asideAnchorEl.hidden = true;
    asideAnchorEl.replaceChildren();
  }
  if (detailsHostEl) {
    clearHtmlCache(detailsHostEl);
    detailsHostEl.replaceChildren();
    delete detailsHostEl.dataset.key;
  }
  if (summaryEl) {
    summaryEl.hidden = true;
    setHtml(summaryEl, "");
  }
  const inspector = document.getElementById("inspector");
  if (inspector) inspector.classList.remove("open");
}

function renderReaderTabs() {
  if (!readerTabListEl) return;
  const zh = language() === "zh-CN";
  syncRightPaneLabels();
  syncKeyedChildren(
    readerTabListEl,
    [...tabs.values()].map((tab) => ({
      key: tab.id,
      create: () => {
        const wrap = document.createElement("div");
        wrap.className = "reader-tab-item";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "reader-tab-btn";
        btn.setAttribute("role", "tab");
        const close = document.createElement("button");
        close.type = "button";
        close.className = "reader-tab-close";
        close.textContent = "×";
        wrap.append(btn, close);
        return wrap;
      },
      update: (node) => {
        const active = tab.id === activeTabId;
        node.classList.toggle("active", active);
        node.classList.toggle("is-revoked", tab.revoked);
        const btn = node.firstElementChild as HTMLButtonElement;
        const close = node.lastElementChild as HTMLButtonElement;
        const displayTitle = tab.revoked ? (zh ? "内容不可用" : "Unavailable") : tab.title;
        btn.setAttribute("aria-selected", String(active));
        btn.title = tab.revoked ? (zh ? "内容已撤权或不可用" : "Content unavailable") : tab.title;
        setHtml(
          btn,
          `<span class="rt-badge">${h(tab.revoked ? "—" : tab.badge)}</span><span class="rt-title">${h(displayTitle)}</span>`,
        );
        btn.onclick = () => {
          setActiveTab(tab.revoked ? "" : tab.id, true);
          activeTabId = tab.id;
          renderReaderTabs();
          renderActiveReaderTab();
        };
        close.setAttribute("aria-label", zh ? `关闭标签 ${displayTitle}` : `Close tab ${displayTitle}`);
        close.onclick = (e) => {
          e.stopPropagation();
          closeReaderTab(tab.id);
        };
      },
    })),
  );
}

function renderActiveReaderTab() {
  if (!readerMetaEl || !readerBodyEl) return;
  const zh = language() === "zh-CN";
  const tab = tabs.get(activeTabId);
  if (!tab) {
    setHtml(readerMetaEl, "");
    clearHtmlCache(readerBodyEl);
    readerBodyEl.innerHTML = `<div class="reader-empty"><strong>${zh ? "本地原件阅读器" : "Local document reader"}</strong><p>${zh ? "打开房间附件、工作原件、工作树 Diff 或审阅报告即可在此多标签对照阅读（仅限本机已授权文件，绝不加载外部网页）。" : "Open any local artifact, work original, worktree diff, or audit snapshot here in multiple tabs (strictly local authorized files — never external URL iframes)."}</p></div>`;
    return;
  }

  if (tab.revoked) {
    setHtml(readerMetaEl, "");
    clearHtmlCache(readerBodyEl);
    readerBodyEl.replaceChildren();
    const box = document.createElement("div");
    box.className = "reader-revoked";
    box.setAttribute("role", "alert");
    box.dataset.revokedCollapsed = "true";
    box.innerHTML = `<strong>${zh ? "原件已收起（权限已撤销或内容不可用）" : "Original collapsed (access revoked or unavailable)"}</strong><p>${zh ? "该文件已不在你的当前授权范围内，正文与标题已清除。" : "This material is no longer within your active authorization; title and body have been cleared."}</p>`;
    readerBodyEl.append(box);
    return;
  }

  // Meta toolbar: return anchor + view mode switcher + download + Ask Aside shortcut + copy
  const retBtn = tab.returnAnchor
    ? `<button type="button" class="text-button" data-reader-back>← ${h(resolveReturnLabel(tab.returnAnchor.label, zh ? "返回原位置" : "Return"))}</button>`
    : "";
  const canToggleSource =
    tab.text !== undefined &&
    (tab.viewerKind === "markdown" ||
      tab.viewerKind === "json" ||
      tab.viewerKind === "csv" ||
      tab.viewerKind === "tsv" ||
      tab.viewerKind === "mermaid" ||
      tab.viewerKind === "diff");
  const isSourceMode = tab.viewMode === "source";
  const modeBtn = canToggleSource
    ? `<button type="button" class="text-button" data-reader-mode="${isSourceMode ? "preview" : "source"}">${isSourceMode ? tr("Preview") : tr("Source")}</button>`
    : "";
  const dlLink =
    tab.downloadUrl && !tab.revoked
      ? `<a class="text-button" href="${h(tab.downloadUrl)}" download="${h(tab.downloadName ?? tab.title)}">${tr("Download")}</a>`
      : "";
  const asideBtn = `<button type="button" class="text-button" data-reader-aside>${zh ? "向此文档旁问" : "Ask aside"}</button>`;
  const copyBtn = tab.text !== undefined ? `<button type="button" class="text-button" data-reader-copy>${zh ? "复制" : "Copy"}</button>` : "";
  setHtml(
    readerMetaEl,
    `<div class="reader-meta-title"><span class="kind-badge kind-${h(tab.viewerKind)}">${h(tab.badge)}</span><strong title="${h(tab.title)}">${h(tab.title)}</strong></div><div class="reader-meta-actions">${retBtn}${modeBtn}${dlLink}${asideBtn}${copyBtn}</div>`,
  );
  const modeEl = readerMetaEl.querySelector<HTMLButtonElement>("[data-reader-mode]");
  if (modeEl) {
    modeEl.onclick = () => {
      tab.viewMode = modeEl.dataset.readerMode === "source" ? "source" : "preview";
      renderActiveReaderTab();
    };
  }
  const backEl = readerMetaEl.querySelector<HTMLButtonElement>("[data-reader-back]");
  if (backEl && tab.returnAnchor) {
    backEl.onclick = () => restoreReturnAnchor(tab.returnAnchor!);
  }
  const askEl = readerMetaEl.querySelector<HTMLButtonElement>("[data-reader-aside]");
  if (askEl) {
    askEl.onclick = () => {
      const epoch = currentPolicyEpoch();
      openAsideForTarget({
        label: tab.title,
        targetKind: tab.source.kind === "worktree_diff" ? "worktree" : "document",
        roomId: activeRoomId(),
        workId:
          tab.source.kind === "work_original" || tab.source.kind === "document"
            ? tab.source.workId
            : undefined,
        workRevision: tab.source.kind === "document" ? tab.source.workRevision : undefined,
        ...(epoch !== undefined ? { policyEpoch: epoch } : {}),
        targetRef: tab.source.kind === "work_original" ? tab.source.ref : tab.id,
      });
    };
  }
  const copyEl = readerMetaEl.querySelector<HTMLButtonElement>("[data-reader-copy]");
  if (copyEl && tab.text !== undefined) {
    copyEl.onclick = () => void copyText(copyEl, tab.text!);
  }

  if (tab.loading) {
    readerBodyEl.innerHTML = `<div class="viewer-loading"><i></i><i></i><i></i></div>`;
    return;
  }
  if (tab.error) {
    readerBodyEl.innerHTML = `<p class="viewer-error" role="alert">${h(tab.error)}</p>`;
    return;
  }

  const stage = document.createElement("div");
  stage.className = "reader-stage";
  readerBodyEl.replaceChildren(stage);
  const renderToken = ++tab.renderSeq;
  const stillActive = () => tabs.get(tab.id) === tab && tab.renderSeq === renderToken && !tab.revoked && stage.isConnected;

  void (async () => {
    try {
      const wantSource = tab.viewMode === "source";
      const tabMatch =
        tab.source.kind === "artifact"
          ? tab.source.match
          : tab.source.kind === "custom_work_file"
            ? tab.source.match
            : undefined;
      if (wantSource && tab.text !== undefined) {
        const { renderCode, revealMatch } = await import("./viewer/source.js");
        if (!stillActive()) return;
        const lang = tab.viewerKind === "diff" ? "diff" : tab.viewerKind === "json" ? "json" : tab.viewerKind === "code" ? codeLang(tab.title) : "text";
        await renderCode(stage, tab.text, lang);
        if (stillActive() && tabMatch) revealMatch(stage, tabMatch);
      } else if (tab.viewerKind === "diff") {
        const diffText = tab.text ?? "";
        if (!diffText.trim()) {
          stage.innerHTML = `<p class="viewer-note">${zh ? "当前工作树相对基线暂无变更。" : "No diff changes against base commit."}</p>`;
        } else {
          const { renderDiff } = await import("./viewer/diff.js");
          if (!stillActive()) return;
          tab.diffHandle?.dispose();
          tab.diffHandle = await renderDiff(
            stage,
            diffText,
            {
              index: 0,
              manifest:
                tab.source.kind === "work_original" || tab.source.kind === "custom_work_file"
                  ? tab.source.manifest
                  : undefined,
              targetFile:
                tab.source.kind === "worktree_diff" || tab.source.kind === "work_original"
                  ? tab.source.targetFile
                  : undefined,
              targetLine:
                tab.source.kind === "worktree_diff" || tab.source.kind === "work_original"
                  ? tab.source.targetLine
                  : undefined,
            },
            {
              virtualViewportHeight: 460,
              onViewSource: () => {
                if (!stillActive()) return;
                tab.viewMode = "source";
                renderActiveReaderTab();
              },
            },
          );
        }
      } else if (tab.viewerKind === "pdf" && tab.mediaBlobUrl) {
        const safeUrl = assertLocalAuthorizedUrl(tab.mediaBlobUrl);
        const frame = document.createElement("iframe");
        frame.className = "viewer-frame reader-pdf-frame";
        frame.title = tab.title;
        frame.src = safeUrl;
        stage.append(frame);
      } else if ((tab.viewerKind === "image" || tab.viewerKind === "svg") && tab.mediaBlobUrl) {
        const safeUrl = assertLocalAuthorizedUrl(tab.mediaBlobUrl);
        const img = document.createElement("img");
        img.className = "reader-image";
        img.src = safeUrl;
        img.alt = tab.title;
        img.draggable = false;
        stage.append(img);
      } else if (tab.viewerKind === "markdown") {
        const { renderMarkdown } = await import("./viewer/markdown.js");
        if (!stillActive()) return;
        await renderMarkdown(stage, (tab.text ?? "").replace(/^\uFEFF/, ""));
      } else if (tab.viewerKind === "mermaid" && tab.text !== undefined) {
        const { renderDiagram } = await import("./viewer/diagram.js");
        if (!stillActive()) return;
        const box = document.createElement("div");
        box.className = "diagram-stage";
        stage.append(box);
        await renderDiagram(box, tab.text);
      } else if ((tab.viewerKind === "csv" || tab.viewerKind === "tsv") && tab.text !== undefined) {
        const [{ default: Papa }, { readTable }, { typedTable, renderTable }] = await Promise.all([
          import("papaparse"),
          import("@keelbay/core"),
          import("./viewer/data.js"),
        ]);
        if (!stillActive()) return;
        const parsed = readTable(Papa.parse, { format: tab.viewerKind, text: tab.text }, "auto");
        const tbl = typedTable(parsed.header, parsed.rows);
        renderTable(stage, tbl, { where: [], search: "" });
      } else if (tab.viewerKind === "xlsx" && tab.rawBytes) {
        const [{ default: readSheets }, { typedTable, renderTable }] = await Promise.all([
          import("read-excel-file/browser"),
          import("./viewer/data.js"),
        ]);
        if (!stillActive()) return;
        const sheets = await readSheets(tab.rawBytes);
        if (!stillActive()) return;
        const first = sheets[0];
        if (first) {
          const tbl = typedTable((first.data[0] ?? []).map((v) => String(v ?? "")), first.data.slice(1) as (string | number | boolean | null)[][]);
          renderTable(stage, tbl, { where: [], search: "" });
        } else {
          stage.innerHTML = `<p class="viewer-note">${language() === "zh-CN" ? "空工作簿。" : "Empty spreadsheet."}</p>`;
        }
      } else if (tab.viewerKind === "json" && tab.text !== undefined) {
        const { renderJsonTree } = await import("./viewer/json-tree.js");
        if (!stillActive()) return;
        try {
          renderJsonTree(stage, displayJson(tab.text));
        } catch {
          const { renderCode } = await import("./viewer/source.js");
          if (stillActive()) await renderCode(stage, tab.text, "json");
        }
      } else if (tab.text !== undefined) {
        const { renderCode, revealMatch } = await import("./viewer/source.js");
        if (!stillActive()) return;
        const lang = tab.viewerKind === "code" ? codeLang(tab.title) : "text";
        await renderCode(stage, tab.text, lang);
        if (stillActive() && tabMatch) {
          revealMatch(stage, tabMatch);
        }
      } else {
        stage.innerHTML = `<p class="viewer-note">${tr("No inline preview for this type. Download it or open it in a new tab.")}</p>`;
      }
      if (stillActive() && readerBodyEl) {
        readerBodyEl.scrollTop = tab.scrollTop;
      }
    } catch (err) {
      if (stillActive()) {
        stage.innerHTML = `<p class="viewer-error" role="alert">${h(err instanceof Error ? err.message : String(err))}</p>`;
      }
    }
  })();
}
