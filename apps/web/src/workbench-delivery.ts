import {
  groupHandoffOriginals,
  humanizeDeliverableName,
  humanizeWorktreeLabel,
  workDisplayTitle,
  type WorkbenchStepRole,
  type WorkOverview,
  type WorkSummary,
} from "@keelbay/core";
import {
  api,
  type AuditProjectionResponse,
  type AuditSeatVerdictView,
  type HandoffBriefResponse,
  type NeedsYouItem,
  type NeedsYouKind,
  type WorktreeDiffReport,
  type WorktreeView,
} from "./api.js";
import { assignmentInputs, type Source } from "./assignment-inputs.js";
import { confirmAction } from "./confirm-dialog.js";
import { syncKeyedChildren } from "./dom-utils.js";
import {
  clearHtmlCache,
  enhanceProse,
  escapeHtml as h,
  formatBytes,
  formatObjectivePreview,
  formatProseConclusion,
  parseStructuredJsonConclusion,
  senderName,
  setHtml,
  stripPlainMarkdown,
  timeLabel,
  toast,
} from "./format.js";
import { localizeErrorMessage } from "./error-messages.js";
import { language, tr } from "./locale.js";
import { syncUrlFromState } from "./router.js";
import { $, room, session, ui } from "./state.js";
import { copyText } from "./viewer/copy.js";
import type { DiffHandle } from "./viewer/diff.js";
import {
  captureWorkDrafts,
  clearAllWorkDrafts,
  executeWorkDetailAction,
  executeWorkDetailSubmit,
  formatWorkActionError,
  freezeStaleWorkDrafts,
  getWorkDraft,
  hasNonEmptyWorkDraft,
  purgeWorkDraft,
  renderPriorDraftBanner,
  restoreWorkDrafts,
  saveWorkDraft,
  saveWorkDraftFromRoot,
} from "./work-actions.js";
import { workDetail } from "./work-detail.js";
import { renderWorkDagMarkup, wireWorkDag } from "./work-dag.js";
import { inspectFile, locateOriginal } from "./work-files.js";
import type { TeamOutcome, Work } from "./work-model.js";
import { workAction } from "./work-overview.js";
import { progressLabel, stepCount, workProgressLabel } from "./work-progress.js";
import { reviewArgs } from "./work-review.js";
import {
  openAsideForTarget,
  openDocumentTab,
  openWorkOriginalTab,
  openWorktreeDiffTab,
  resolveReturnLabel,
  restoreReturnAnchor,
  revalidateReaderTabs,
  syncAsideContextOnRender,
  syncAsideWorkAnchor,
  syncAsideWorkSummaries,
  type ReturnAnchor,
} from "./workbench-reader.js";

type LiveGitCheck = {
  dirty: boolean;
  aheadOfBase: boolean;
  workdirBusy: boolean;
  headCommit: string;
  observedAt: string;
};

type DeliverySelectionIntent =
  | { kind: "work"; workId: string }
  | { kind: "worktree"; worktreeId: string }
  | { kind: "auto" };

type WorktreeDisplayState = {
  kind: "busy" | "removing" | "dirty" | "clean" | "unchecked";
  label: string;
  detail: string;
};

type WorkbenchCache = {
  roomId: string;
  overview?: WorkOverview;
  worktrees: WorktreeView[];
  work?: Work;
  audit?: AuditProjectionResponse;
  brief?: HandoffBriefResponse;
  diff?: WorktreeDiffReport;
  teamReview?: TeamOutcome;
};

const cache: WorkbenchCache = { roomId: "", worktrees: [] };
/** Live Git dirty/clean observations strictly separated from registry lifecycle status (`contract-check`). */
const liveGitChecks = new Map<string, LiveGitCheck>();
let selectedWorktreeMode: "bound" | "independent" | "none" = "none";
let lastSidebarCursor = "";
let lastDeliveryCursor = "";
let fetchingSidebar = false;
let queuedSidebar = false;
let fetchingDelivery = false;
/** Monotonic sequence for discarding stale async fetch responses (incremented on every renderDeliveryView). */
let deliveryFetchSeq = 0;
/** Switch epoch incremented ONLY on room/work/worktree switch, offline reset, or post-mutation remount (`UX-B3-02` & `P0 contract-check`).
 * Same-work background SSE refreshes do NOT bump this counter, so live inline clicks are never silently swallowed! */
let inlineSwitchEpoch = 0;
let diffHandle: DiffHandle | undefined;
let lastRenderedDiffSig = "";
let lastScrolledQueueWorkId = "";
type MountedInlineTarget = {
  work: Work;
  workId: string;
  revision: number;
  progressStamp: string;
  roomId: string;
  switchEpoch: number;
  lang: string;
  teamReviewSig: string;
};
let mountedInlineWork: MountedInlineTarget | null = null;
let inlineReadSources: (() => Source[] | undefined) | undefined;
let inlineWorkBusy = false;
let suppressAutoDeliveryDuringMutation = false;
let activeReturnAnchor: ReturnAnchor | undefined;
let deliveryShellMounted = false;
let requestRefreshCb: (() => Promise<void> | void) | undefined;
let openCreateCb: ((roomId: string) => void) | undefined;
let openAccessCb: ((roomId: string, focusMember?: string) => void) | undefined;
let openResultsCb: ((roomId: string, work: Work, mode: "results" | "confirm-and-share") => void) | undefined;
let closeWorkUtilityCb: (() => void) | undefined;
let openContextTabCb: ((tab: "learning" | "history") => void) | undefined;
let openConversationCb: ((roomId: string, view?: "delivery" | "chat", workId?: string) => void) | undefined;
let openNativeSessionCb: ((sessionId: string) => void) | undefined;

export function bindDeliveryWorkbench(opts: {
  requestRefresh: () => Promise<void> | void;
  onOpenCreate: (roomId: string) => void;
  onOpenAccess: (roomId: string, focusMember?: string) => void;
  onOpenResults: (roomId: string, work: Work, mode: "results" | "confirm-and-share") => void;
  onCloseWorkUtility?: () => void;
  onOpenContextTab?: (tab: "learning" | "history") => void;
  onOpenConversation?: (roomId: string, view?: "delivery" | "chat", workId?: string) => void;
  onOpenNativeSession?: (sessionId: string) => void;
}) {
  requestRefreshCb = opts.requestRefresh;
  openCreateCb = opts.onOpenCreate;
  openAccessCb = opts.onOpenAccess;
  openResultsCb = opts.onOpenResults;
  closeWorkUtilityCb = opts.onCloseWorkUtility;
  openContextTabCb = opts.onOpenContextTab;
  openConversationCb = opts.onOpenConversation;
  openNativeSessionCb = opts.onOpenNativeSession;
}

function purgeWorkDrafts(workId: string) {
  purgeWorkDraft(workId);
}

export function saveMountedInlineDraft() {
  const inlineHost = document.getElementById("deliveryInlineWork");
  if (!mountedInlineWork || !inlineHost || inlineHost.childElementCount === 0) return;
  saveWorkDraftFromRoot(inlineHost, mountedInlineWork);
}

/** Sync `#deliveryInlineWork` from the single shared `workDraftsByWork` store after external updates (`contract-check`). */
export function syncInlineWorkDraftFromStore() {
  const inlineHost = document.getElementById("deliveryInlineWork");
  if (!mountedInlineWork || !inlineHost || inlineHost.childElementCount === 0) return;
  if (inlineHost.querySelector("[data-inline-stale-banner]")) return;
  const saved = getWorkDraft(mountedInlineWork.workId);
  if (!saved) {
    restoreWorkDrafts(inlineHost, undefined, { clearEmpty: true });
  } else if (saved.revision === mountedInlineWork.revision && saved.progressStamp === mountedInlineWork.progressStamp) {
    restoreWorkDrafts(inlineHost, saved.draft, { clearEmpty: true });
  }
}

/** Immediately save outgoing draft, bump `inlineSwitchEpoch`, and lock the old inline DOM before any async fetch
 * when switching rooms, works, or bound worktrees so old buttons can NEVER execute against a new work (`P0 contract-check`). */
function lockInlineForSwitch() {
  saveMountedInlineDraft();
  inlineSwitchEpoch += 1;
  const inlineHost = document.getElementById("deliveryInlineWork");
  if (!inlineHost) return;
  inlineHost.inert = true;
  inlineHost.dataset.switching = "true";
  inlineHost.dataset.switchingLabel = language() === "zh-CN" ? "正在切换工作…" : "Switching work…";
}

function clearInlineMountDataset() {
  const inlineHost = document.getElementById("deliveryInlineWork");
  if (!inlineHost) return;
  delete inlineHost.dataset.mountedWorkId;
  delete inlineHost.dataset.mountedRevision;
  delete inlineHost.dataset.mountedEpoch;
  delete inlineHost.dataset.switching;
  delete inlineHost.dataset.switchingLabel;
  inlineHost.inert = false;
}

function unlockInlineMount(workId: string, revision: number, epoch: number) {
  const inlineHost = document.getElementById("deliveryInlineWork");
  if (!inlineHost) return;
  inlineHost.dataset.mountedWorkId = workId;
  inlineHost.dataset.mountedRevision = String(revision);
  inlineHost.dataset.mountedEpoch = String(epoch);
  delete inlineHost.dataset.switching;
  delete inlineHost.dataset.switchingLabel;
  if (!inlineWorkBusy) inlineHost.inert = false;
}

export function clearDeliveryWorkbenchOnOffline() {
  diffHandle?.dispose();
  diffHandle = undefined;
  lastRenderedDiffSig = "";
  inlineSwitchEpoch += 1;
  cache.roomId = "";
  cache.overview = undefined;
  cache.worktrees = [];
  cache.work = undefined;
  cache.audit = undefined;
  cache.brief = undefined;
  cache.diff = undefined;
  cache.teamReview = undefined;
  liveGitChecks.clear();
  clearAllWorkDrafts();
  mountedInlineWork = null;
  inlineReadSources = undefined;
  inlineWorkBusy = false;
  clearInlineMountDataset();
  selectedWorktreeMode = "none";
  lastSidebarCursor = "";
  lastDeliveryCursor = "";
  lastScrolledQueueWorkId = "";
  queuedSidebar = false;
  activeReturnAnchor = undefined;
  const counters = $("workbenchCounters");
  if (counters) {
    counters.hidden = true;
    setHtml(counters, "");
  }
  const wtSec = $("worktreeSection");
  if (wtSec) wtSec.hidden = true;
  const wtTree = $("worktreeTree");
  if (wtTree) wtTree.replaceChildren();
  const awSec = $("activeWorksSection");
  if (awSec) awSec.hidden = true;
  const awTree = $("activeWorksTree");
  if (awTree) awTree.replaceChildren();
  if (closeWorkUtilityCb) {
    closeWorkUtilityCb();
  } else {
    const utilPanel = document.getElementById("deliveryInlineUtility");
    if (utilPanel) utilPanel.hidden = true;
  }
  for (const id of ["deliveryEmptyState", "deliveryQueue", "deliveryDagPanel", "deliveryAuditPanel", "deliveryDiffPanel", "deliveryHandoffPanel", "deliveryInlineWork"]) {
    const el = document.getElementById(id);
    if (el) {
      clearHtmlCache(el);
      el.replaceChildren();
    }
  }
  const emptyEl = document.getElementById("deliveryEmptyState");
  if (emptyEl) emptyEl.hidden = true;
  const dagEl = document.getElementById("deliveryDagPanel");
  if (dagEl) dagEl.hidden = true;
  const detailsWrap = document.getElementById("deliveryWorkDetails") as HTMLDetailsElement | null;
  if (detailsWrap) detailsWrap.hidden = true;
}

/** Separate registry lifecycle status (`active`/`removing`) from observed live Git cleanliness (`contract-check`). */
function worktreeDisplayState(wt: WorktreeView, zh: boolean): WorktreeDisplayState {
  const live = liveGitChecks.get(wt.id);
  if (wt.workdirBusy || live?.workdirBusy) {
    return {
      kind: "busy",
      label: zh ? "占用" : "busy",
      detail: zh ? "工作目录租约占用中" : "Workdir lease busy",
    };
  }
  if (wt.status === "removing") {
    return {
      kind: "removing",
      label: zh ? "回收中" : "removing",
      detail: zh ? "工作树正在回收" : "Worktree removal in progress",
    };
  }
  if (live) {
    const at = timeLabel(Date.parse(live.observedAt));
    return live.dirty
      ? {
          kind: "dirty",
          label: zh ? "有改动" : "dirty",
          detail: zh ? `实时 Git 检查于 ${at}：有未提交改动` : `Live Git check at ${at}: uncommitted changes`,
        }
      : {
          kind: "clean",
          label: zh ? "干净" : "clean",
          detail: zh ? `实时 Git 检查于 ${at}：工作树干净` : `Live Git check at ${at}: working tree clean`,
        };
  }
  if (wt.status === "dirty") {
    return {
      kind: "dirty",
      label: zh ? "有改动" : "dirty",
      detail: zh ? "登记状态：有改动" : "Registry status: dirty",
    };
  }
  return {
    kind: "unchecked",
    label: zh ? "未检查" : "unchecked",
    detail: zh ? "已登记（尚未执行实时 Git 状态检查）" : "Registered (live Git status not checked yet)",
  };
}

function worktreesBoundToWork(workId: string): WorktreeView[] {
  if (!workId) return [];
  return cache.worktrees.filter((w) => w.boundWorkId === workId);
}

/** Single authoritative target resolver shared by left sidebar trees, top queue, deep links,
 * room switches, and refreshes (`contract-check`). NEVER falls back to an unrelated global worktree. */
function resolveDeliveryTarget(
  list: Array<{ group: string; item: WorkSummary }>,
  intent: DeliverySelectionIntent,
): { workId: string; worktreeId: string; mode: "bound" | "independent" | "none" } {
  const hasWorkInRoom = (id: string) => Boolean(id) && list.some((x) => x.item.workId === id);

  // 1) Resolve authoritative workId within current room.
  let workId = "";
  if (intent.kind === "work") {
    workId = hasWorkInRoom(intent.workId) ? intent.workId : (list[0]?.item.workId ?? "");
  } else if (intent.kind === "worktree") {
    const wt = cache.worktrees.find((w) => w.id === intent.worktreeId);
    if (wt?.boundWorkId && hasWorkInRoom(wt.boundWorkId)) {
      workId = wt.boundWorkId;
    } else if (hasWorkInRoom(ui.selectedWorkId)) {
      workId = ui.selectedWorkId;
    } else {
      workId = list[0]?.item.workId ?? "";
    }
  } else {
    workId = hasWorkInRoom(ui.selectedWorkId) ? ui.selectedWorkId : (list[0]?.item.workId ?? "");
  }

  // 2) Resolve associated worktree strictly by boundWorkId (NEVER fall back to cache.worktrees[0]!).
  const bound = worktreesBoundToWork(workId);
  if (intent.kind === "worktree") {
    const wt = cache.worktrees.find((w) => w.id === intent.worktreeId);
    if (!wt) {
      return { workId, worktreeId: bound[0]?.id ?? "", mode: bound.length ? "bound" : "none" };
    }
    if (workId && wt.boundWorkId === workId) {
      return { workId, worktreeId: wt.id, mode: "bound" };
    }
    return { workId, worktreeId: wt.id, mode: "independent" };
  }

  if (bound.length > 0) {
    const keepBound =
      intent.kind === "auto" &&
      selectedWorktreeMode === "bound" &&
      bound.some((w) => w.id === ui.selectedWorktreeId);
    const preferred = [...bound].sort((a, b) => {
      const la = liveGitChecks.get(a.id);
      const lb = liveGitChecks.get(b.id);
      const score = (w: WorktreeView, l?: LiveGitCheck) =>
        (l?.dirty || l?.aheadOfBase ? 4 : 0) +
        (w.boundStepId && !/(review|audit|verify)/i.test(w.boundStepId) ? 2 : 0) +
        (w.status === "dirty" ? 1 : 0);
      const diff = score(b, lb) - score(a, la);
      return diff !== 0 ? diff : String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? ""));
    })[0]!;
    return {
      workId,
      worktreeId: keepBound ? ui.selectedWorktreeId : preferred.id,
      mode: "bound",
    };
  }

  return { workId, worktreeId: "", mode: "none" };
}

function allSummaries(board?: WorkOverview): Array<{ group: string; item: WorkSummary }> {
  if (!board) return [];
  const order = ["decisions", "delivered", "blocked", "ongoing", "coordinator", "paused", "affected", "previous"] as const;
  const out: Array<{ group: string; item: WorkSummary }> = [];
  for (const g of order) {
    const entries = board[g]?.entries ?? [];
    for (const item of entries) out.push({ group: g, item });
  }
  return out;
}

// ── Left-Pane Live Counters, Git Worktrees Tree & Active Works Tree (Keyed DOM) ──

function deliveryDirtyKey(curRoomId: string): string {
  return `${curRoomId}|${ui.snapshot?.deliveryRevision ?? 0}|${ui.snapshot?.policyEpoch ?? 0}`;
}

export function renderWorkbenchSidebar(forceFetch = false) {
  if (!ui.connected || !ui.model) return;
  const hasWork = Boolean(ui.snapshot?.modules?.includes("work"));
  const countersEl = $("workbenchCounters");
  const wtSec = $("worktreeSection");
  const awSec = $("activeWorksSection");
  if (!hasWork) {
    if (countersEl) countersEl.hidden = true;
    if (wtSec) wtSec.hidden = true;
    if (awSec) awSec.hidden = true;
    return;
  }

  const curRoomId = ui.selection.kind === "room" ? room().id : "";
  const cursorKey = deliveryDirtyKey(curRoomId);
  const scopeChanged = cache.roomId !== curRoomId;
  if (scopeChanged) {
    if (mountedInlineWork && mountedInlineWork.roomId !== curRoomId) {
      saveMountedInlineDraft();
      inlineSwitchEpoch += 1;
      mountedInlineWork = null;
      inlineReadSources = undefined;
      clearInlineMountDataset();
      const inlineHost = document.getElementById("deliveryInlineWork");
      if (inlineHost) {
        clearHtmlCache(inlineHost);
        inlineHost.replaceChildren();
      }
      const detailsWrap = document.getElementById("deliveryWorkDetails") as HTMLDetailsElement | null;
      if (detailsWrap) detailsWrap.hidden = true;
      if (closeWorkUtilityCb) {
        closeWorkUtilityCb();
      } else {
        const utilPanel = document.getElementById("deliveryInlineUtility");
        if (utilPanel) utilPanel.hidden = true;
      }
    }
    cache.roomId = curRoomId;
    cache.overview = undefined;
    lastDeliveryCursor = "";
  }

  paintSidebarFromCache();

  const needFetch = forceFetch || scopeChanged || lastSidebarCursor !== cursorKey;
  if (!needFetch) return;
  if (fetchingSidebar) {
    queuedSidebar = true;
    return;
  }

  fetchingSidebar = true;
  const targetRoom = curRoomId;
  const fetchedKey = cursorKey;
  void Promise.all([
    api.tool<WorkOverview>("work_overview", targetRoom ? { roomId: targetRoom } : {}),
    api.worktrees().then((r) => r.worktrees),
    api.needsYou().catch(() => null),
  ])
    .then(([overview, worktrees, needsYou]) => {
      if (!ui.connected) return;
      if (needsYou) ui.needsYou = needsYou;
      if (targetRoom === cache.roomId && overview) {
        cache.overview = overview;
        syncAsideWorkSummaries(allSummaries(overview).map((x) => x.item));
      }
      if (worktrees) {
        cache.worktrees = worktrees.filter((w) => w.status !== "archived");
        const activeIds = new Set(cache.worktrees.map((w) => w.id));
        for (const id of liveGitChecks.keys()) {
          if (!activeIds.has(id)) liveGitChecks.delete(id);
        }
        revalidateReaderTabs({ activeWorktreeIds: activeIds });
      }
      lastSidebarCursor = fetchedKey;
      paintSidebarFromCache();
      if (!suppressAutoDeliveryDuringMutation && ui.selection.kind === "room" && ui.view === "delivery") {
        void renderDeliveryView(false);
      }
    })
    .catch(() => {
      // Non-fatal: keep last cached sidebar tree.
    })
    .finally(() => {
      fetchingSidebar = false;
      if (queuedSidebar) {
        queuedSidebar = false;
        renderWorkbenchSidebar(false);
      }
    });
}

function paintSidebarFromCache() {
  const zh = language() === "zh-CN";
  const countersEl = $("workbenchCounters");
  const wtSec = $("worktreeSection");
  const wtTree = $("worktreeTree");
  const awSec = $("activeWorksSection");
  const awTree = $("activeWorksTree");
  const wtLabel = $("worktreeHeadingLabel");
  const awLabel = $("activeWorksHeadingLabel");
  if (wtLabel) wtLabel.textContent = zh ? "工作树" : "Worktrees";
  if (awLabel) awLabel.textContent = zh ? "活跃工作" : "Active work";

  const board = cache.overview;
  const ny = ui.needsYou;
  const wtCount = cache.worktrees.length;

  if (countersEl) {
    const nyKinds: Array<{ kind: NeedsYouKind; label: string; count: number; item?: NeedsYouItem }> = ny
      ? ([
          { kind: "decide", label: tr("Decide"), count: ny.counts.decide },
          { kind: "answer", label: tr("Answer"), count: ny.counts.answer },
          { kind: "reply", label: tr("Reply"), count: ny.counts.reply },
          { kind: "failed", label: tr("Failed"), count: ny.counts.failed },
          { kind: "new", label: tr("New"), count: ny.counts.new },
        ] as const)
          .filter((entry) => entry.count > 0)
          .map((entry) => ({
            ...entry,
            item: ny.items.find((i) => i.kind === entry.kind),
          }))
      : [];
    const decisionsCount = board?.decisions?.total ?? 0;
    const ongoingCount = (board?.ongoing?.total ?? 0) + (board?.delivered?.total ?? 0) + (board?.coordinator?.total ?? 0);
    const show = nyKinds.length > 0 || decisionsCount > 0 || ongoingCount > 0 || wtCount > 0;
    countersEl.hidden = !show;
    if (show) {
      const nyHtml = nyKinds
        .map(
          (entry) =>
            `<button type="button" class="wc-pill has-alert ny-pill" data-needs-you-kind="${entry.kind}" title="${h(entry.item?.title ?? entry.label)}"><span>${h(entry.label)}</span><b>${entry.count}</b></button>`,
        )
        .join("");
      const activePill = ongoingCount
        ? `<button type="button" class="wc-pill${ui.sidebarFilter === "all" ? " active" : ""}" data-wb-filter="all"><span>${zh ? "进行中" : "Active"}</span><b>${ongoingCount}</b></button>`
        : "";
      const wtPill = wtCount
        ? `<button type="button" class="wc-pill${ui.sidebarFilter === "worktrees" ? " active" : ""}" data-wb-filter="worktrees"><span>${zh ? "工作树" : "WT"}</span><b>${wtCount}</b></button>`
        : "";
      setHtml(countersEl, nyHtml + activePill + wtPill);
      for (const btn of countersEl.querySelectorAll<HTMLButtonElement>("[data-needs-you-kind]")) {
        btn.onclick = () => {
          const kind = btn.dataset.needsYouKind as NeedsYouKind;
          const first = ui.needsYou?.items.find((i) => i.kind === kind);
          if (kind === "decide") {
            openContextTabCb?.("learning");
          } else if ((kind === "answer" || kind === "reply") && first?.conversation) {
            openConversationCb?.(first.conversation, "delivery", first.ref);
          } else if (first?.conversation) {
            openConversationCb?.(first.conversation, "chat");
          }
        };
      }
      for (const btn of countersEl.querySelectorAll<HTMLButtonElement>("[data-wb-filter]")) {
        btn.onclick = () => {
          ui.sidebarFilter = btn.dataset.wbFilter as typeof ui.sidebarFilter;
          if (ui.selection.kind === "room") {
            ui.view = "delivery";
            openDeliveryWorkbench();
          } else if (ui.roomId) {
            ui.selection = { kind: "room", id: ui.roomId };
            ui.view = "delivery";
            openDeliveryWorkbench();
          }
          paintSidebarFromCache();
        };
      }
    }
  }

  // Keyed Git Worktrees Tree
  if (wtSec && wtTree) {
    wtSec.hidden = cache.worktrees.length === 0;
    syncKeyedChildren(
      wtTree,
      cache.worktrees.map((wt) => ({
        key: `wt:${wt.id}`,
        create: () => {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "wt-row";
          return btn;
        },
        update: (node) => {
          const btn = node as HTMLButtonElement;
          const active = ui.view === "delivery" && ui.selectedWorktreeId === wt.id;
          const gitState = worktreeDisplayState(wt, zh);
          btn.className = `wt-row${active ? " active" : ""}${gitState.kind === "dirty" ? " is-dirty" : ""}`;
          btn.dataset.worktree = wt.id;
          btn.dataset.gitState = gitState.kind;
          if (wt.boundWorkId) btn.dataset.boundWork = wt.boundWorkId;
          else delete btn.dataset.boundWork;
          const boundLabel = wt.boundSessionId ? session(wt.boundSessionId)?.alias ?? wt.boundSessionId : "";
          const boundTitle = wt.boundWorkId ? ui.snapshot?.workTitles?.[wt.boundWorkId] ?? "" : "";
          const wtLabel = humanizeWorktreeLabel(wt.branch, { workTitle: boundTitle, zh });
          btn.title = [wtLabel, boundTitle && boundTitle !== wtLabel ? boundTitle : "", gitState.detail].filter(Boolean).join(" · ");
          setHtml(
            btn,
            `<span class="wt-dot ${h(gitState.kind)}"></span><span class="wt-name"><b class="ltr-isolate" dir="ltr">${h(wtLabel)}</b>${boundLabel ? `<small class="handle-token" dir="ltr">@${h(boundLabel)}</small>` : boundTitle && boundTitle !== wtLabel ? `<small>${h(boundTitle)}</small>` : ""}</span><span class="wt-state">${h(gitState.label)}</span>`,
          );
          btn.onclick = () => {
            if (ui.selection.kind !== "room" && ui.roomId) ui.selection = { kind: "room", id: ui.roomId };
            openDeliveryWorkbench({ worktreeId: wt.id });
          };
        },
      })),
    );
  }

  // Keyed Active Works Step Tree
  if (awSec && awTree) {
    const items = allSummaries(board).filter(({ group }) =>
      ui.sidebarFilter === "decisions" ? group === "decisions" || group === "blocked" || group === "affected" : group !== "previous",
    );
    awSec.hidden = items.length === 0;
    syncKeyedChildren(
      awTree,
      items.slice(0, 8).map(({ group, item }) => ({
        key: `aw:${item.workId}`,
        create: () => {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "aw-row";
          return btn;
        },
        update: (node) => {
          const btn = node as HTMLButtonElement;
          const active = ui.view === "delivery" && ui.selectedWorkId === item.workId;
          const needsDecision = group === "decisions" || group === "blocked" || group === "affected";
          btn.className = `aw-row${active ? " active" : ""}${needsDecision ? " needs-you" : ""}`;
          btn.dataset.activeWork = item.workId;
          const status = workAction(item) ?? workProgressLabel(item.state);
          const dots = item.steps
            .slice(0, 6)
            .map((s) => `<i class="aw-step-dot" data-state="${h(s.status)}" title="${h(s.id)}: ${h(progressLabel(s.status))}"></i>`)
            .join("");
          const displayTitle = workDisplayTitle(item);
          btn.title = `${displayTitle} · ${status}`;
          setHtml(
            btn,
            `<span class="aw-main"><b>${h(displayTitle)}</b><small>${h(status)} · ${h(stepCount(item.steps))}</small></span><span class="aw-steps">${dots}</span>`,
          );
          btn.onclick = () => {
            if (ui.selection.kind !== "room" && ui.roomId) ui.selection = { kind: "room", id: ui.roomId };
            openDeliveryWorkbench({ workId: item.workId });
          };
        },
      })),
    );
  }
}

// ── Center-Pane Delivery & Diff Main Stage (`#deliveryView`) ──

export function openDeliveryWorkbench(opts: { workId?: string; worktreeId?: string; targetFile?: string; targetLine?: number; returnAnchor?: ReturnAnchor; pushUrl?: boolean } = {}) {
  const intent: DeliverySelectionIntent = opts.workId
    ? { kind: "work", workId: opts.workId }
    : opts.worktreeId
      ? { kind: "worktree", worktreeId: opts.worktreeId }
      : { kind: "auto" };
  if (opts.returnAnchor) activeReturnAnchor = opts.returnAnchor;
  ui.view = "delivery";
  // Sync tabs & view visibility cleanly
  for (const button of document.querySelectorAll<HTMLButtonElement>('button[role="tab"][data-view]')) {
    const selected = button.dataset.view === "delivery";
    button.tabIndex = selected ? 0 : -1;
    button.setAttribute("aria-selected", String(selected));
  }
  $("deliveryView").hidden = false;
  $("roomView").hidden = true;
  $("chatView").hidden = true;
  $("flowView").hidden = true;
  $("activityPanel").hidden = true;
  $("contentShell").dataset.activeView = "delivery";
  ui.renderedView = "delivery";
  ensureDeliveryShell();
  if (opts.workId) {
    ui.selectedWorkId = opts.workId;
    const summary = cache.overview ? allSummaries(cache.overview).find((x) => x.item.workId === opts.workId)?.item : undefined;
    syncAsideWorkAnchor({
      workId: opts.workId,
      roomId: summary?.roomId ?? room().id,
      revision: summary?.revision ?? 1,
      objective: summary ? workDisplayTitle(summary, 48) : opts.workId,
    });
  } else if (opts.worktreeId) {
    const wt = cache.worktrees.find((x) => x.id === opts.worktreeId);
    if (wt?.boundWorkId) {
      const summary = cache.overview ? allSummaries(cache.overview).find((x) => x.item.workId === wt.boundWorkId)?.item : undefined;
      syncAsideWorkAnchor({
        workId: wt.boundWorkId,
        roomId: summary?.roomId ?? room().id,
        revision: summary?.revision ?? 1,
        objective: summary ? workDisplayTitle(summary, 48) : wt.boundWorkId,
      });
    } else {
      syncAsideWorkAnchor(undefined);
    }
  }
  if (opts.worktreeId) ui.selectedWorktreeId = opts.worktreeId;
  if (opts.pushUrl !== false) syncUrlFromState("push");
  void renderDeliveryView(true, opts.targetFile, opts.targetLine, intent);
}

function bindDeliveryAsideAnchor() {
  const asideTab = document.getElementById("asideQuickBtn");
  if (!asideTab || asideTab.dataset.dlvAnchorBound) return;
  asideTab.dataset.dlvAnchorBound = "true";
  asideTab.addEventListener("click", () => {
    if (ui.selection.kind !== "room" || ui.view !== "delivery") return;
    // CODEX-V3-contract-check: Never anchor Ask aside to stale `cache.work` when `ui.selectedWorkId`
    // has already moved to another work while async fetches are still in flight.
    const w = cache.work && (!ui.selectedWorkId || cache.work.workId === ui.selectedWorkId) ? cache.work : undefined;
    const summary =
      !w && ui.selectedWorkId && cache.overview
        ? allSummaries(cache.overview).find((x) => x.item.workId === ui.selectedWorkId)?.item
        : undefined;
    const wt = cache.worktrees.find((x) => x.id === ui.selectedWorktreeId);
    const liveEpoch = cache.audit?.policyEpoch ?? ui.snapshot?.policyEpoch;
    if (w) {
      openAsideForTarget({
        label: workDisplayTitle(w, 48),
        targetKind: "work",
        roomId: w.roomId,
        workId: w.workId,
        workRevision: w.revision,
        ...(liveEpoch !== undefined ? { policyEpoch: liveEpoch } : {}),
      });
    } else if (summary) {
      openAsideForTarget({
        label: workDisplayTitle(summary, 48),
        targetKind: "work",
        roomId: summary.roomId,
        workId: summary.workId,
        workRevision: summary.revision,
        ...(liveEpoch !== undefined ? { policyEpoch: liveEpoch } : {}),
      });
    } else if (wt) {
      openAsideForTarget({
        label: wt.branch,
        targetKind: "worktree",
        roomId: room().id || undefined,
        ...(liveEpoch !== undefined ? { policyEpoch: liveEpoch } : {}),
        targetRef: wt.id,
      });
    }
  });
}

export function ensureDeliveryShell(): HTMLElement {
  const host = $("deliveryView");
  bindDeliveryAsideAnchor();
  if (deliveryShellMounted && host.querySelector("#deliveryQueue")) return host;
  // UX-POLISH: Eliminate redundant Row 4 toolbar ("Delivery & Diff workbench" / Refresh / duplicate Ask aside / Room access).
  // Primary "+ New work" and quiet "Room ▾" menu now live cleanly in the room header, and Ask aside lives in the Right Pane tab bar.
  host.innerHTML = `<section id="deliveryInlineUtility" class="dlv-card dlv-utility-panel" hidden></section>
    <section id="deliveryEmptyState" class="dlv-card dlv-empty-state" hidden></section>
    <div id="deliveryQueue" class="dlv-queue" role="list"></div>
    <div id="deliveryDagPanel" class="dlv-dag-panel" hidden></div>
    <div class="dlv-stage-grid">
      <section id="deliveryAuditPanel" class="dlv-card dlv-audit-panel"></section>
      <section id="deliveryDiffPanel" class="dlv-card dlv-diff-panel"></section>
    </div>
    <details id="deliveryWorkDetails" class="dlv-card dlv-work-inline" hidden>
      <summary id="deliveryWorkDetailsSummary"></summary>
      <p id="deliveryWorkError" class="aside-error" role="alert" hidden></p>
      <div id="deliveryInlineWork" class="work-body dlv-work-summary"></div>
    </details>
    <section id="deliveryHandoffPanel" class="dlv-card dlv-handoff-panel" hidden></section>`;

  $("dlvRefreshBtn").onclick = () => {
    const menu = document.getElementById("roomMoreMenu") as HTMLDetailsElement | null;
    if (menu?.open) menu.open = false;
    void renderDeliveryView(true);
  };
  $("dlvNewWorkBtn").onclick = () => {
    saveMountedInlineDraft();
    openCreateCb?.(room().id);
  };
  $("dlvReturnBtn").onclick = () => {
    const ret = activeReturnAnchor;
    activeReturnAnchor = undefined;
    $("dlvReturnBtn").hidden = true;
    if (ret) restoreReturnAnchor(ret);
  };
  bindDeliveryAsideAnchor();
  deliveryShellMounted = true;
  return host;
}

export async function renderDeliveryView(
  force = false,
  targetFile?: string,
  targetLine?: number,
  intent: DeliverySelectionIntent = { kind: "auto" },
) {
  if (!ui.connected || !ui.model || ui.selection.kind !== "room" || ui.view !== "delivery") return;
  ensureDeliveryShell();
  const zh = language() === "zh-CN";
  $("dlvRefreshBtn").textContent = zh ? "↻ 刷新交付状态" : "↻ Refresh deliveries";
  $("dlvNewWorkBtn").textContent = zh ? "＋ 新建工作" : "＋ New work";
  const retBtn = $("dlvReturnBtn");
  retBtn.hidden = !activeReturnAnchor;
  if (activeReturnAnchor) retBtn.textContent = `← ${resolveReturnLabel(activeReturnAnchor.label, zh ? "返回原位置" : "Return to prior spot")}`;

  const curRoomId = room().id;
  const hasWork = Boolean(ui.snapshot?.modules?.includes("work"));
  if (!hasWork) {
    saveMountedInlineDraft();
    inlineSwitchEpoch += 1;
    mountedInlineWork = null;
    inlineReadSources = undefined;
    clearInlineMountDataset();
    $("deliveryQueue").replaceChildren();
    setHtml(
      $("deliveryAuditPanel"),
      `<p class="inspector-caption">${zh ? "当前工作区未启用 Work 模块。" : "The Work module is not enabled in this workspace."}</p>`,
    );
    clearHtmlCache($("deliveryDiffPanel"));
    $("deliveryDiffPanel").replaceChildren();
    $("deliveryHandoffPanel").hidden = true;
    $("deliveryWorkDetails").hidden = true;
    return;
  }

  const roomChanged = cache.roomId !== curRoomId;
  // Hold passive background auto-reloads while an explicit decision-hold or suspended-progress
  // notice is waiting for the owner to click "View current/latest work" (zero unsolicited read receipts).
  const holdNotice = document.querySelector(
    "#deliveryInlineWork [data-sync-decision-banner], #deliveryInlineWork [data-follow-work]:not([hidden])",
  );
  if (
    !force &&
    !roomChanged &&
    intent.kind === "auto" &&
    !targetFile &&
    targetLine === undefined &&
    holdNotice
  ) {
    return;
  }
  const currentDeliveryCursor = `${deliveryDirtyKey(curRoomId)}|${ui.selectedWorkId}|${ui.selectedWorktreeId}|${language()}`;
  const langChanged = Boolean(lastDeliveryCursor && !lastDeliveryCursor.endsWith(`|${language()}`));
  // Dirty cursor gate (`DTS-P-UX-12`): unrelated chat messages do NOT advance `deliveryRevision` or `policyEpoch`,
  // so sitting on Delivery view makes ZERO redundant `worktreeDiff`/`git diff`/`work_get`/`auditProjection`/`handoffBrief` calls!
  if (
    !force &&
    !roomChanged &&
    intent.kind === "auto" &&
    !targetFile &&
    targetLine === undefined &&
    cache.overview &&
    lastDeliveryCursor === currentDeliveryCursor
  ) {
    return;
  }
  if (fetchingDelivery && !force && !roomChanged && !langChanged && intent.kind === "auto") return;
  // P0 contract-check & ui-check: Immediately save outgoing draft & lock old inline DOM the instant a switch starts
  // (including clicking a left-tree worktree bound to another work!), BEFORE any network call!
  // Same-work background SSE refreshes do NOT call lockInlineForSwitch(), so live clicks are never swallowed (`UX-B3-02`).
  const clickedWt = intent.kind === "worktree" ? cache.worktrees.find((w) => w.id === intent.worktreeId) : undefined;
  const wtChangesWork =
    intent.kind === "worktree" &&
    (!clickedWt || (clickedWt.boundWorkId ?? "") !== (mountedInlineWork?.workId ?? ""));
  if (roomChanged || (intent.kind === "work" && intent.workId !== mountedInlineWork?.workId) || wtChangesWork) {
    lockInlineForSwitch();
  }
  if (roomChanged) {
    ui.selectedWorkId = "";
    ui.selectedWorktreeId = "";
    selectedWorktreeMode = "none";
    lastScrolledQueueWorkId = "";
    // CODEX-V3-contract-check: Synchronously reset Ask aside before any await on room switch.
    syncAsideWorkAnchor(undefined);
  } else if (intent.kind === "work" && intent.workId) {
    // CODEX-V3-contract-check: Synchronously switch/clear Ask aside before any await so prior work
    // answers NEVER remain visible beside the newly selected work during slow fetches.
    ui.selectedWorkId = intent.workId;
    const summary = cache.overview ? allSummaries(cache.overview).find((x) => x.item.workId === intent.workId)?.item : undefined;
    syncAsideWorkAnchor({
      workId: intent.workId,
      roomId: summary?.roomId ?? curRoomId,
      revision: summary?.revision ?? 1,
      objective: summary ? workDisplayTitle(summary, 48) : intent.workId,
    });
  } else if (wtChangesWork) {
    if (clickedWt?.boundWorkId) {
      ui.selectedWorkId = clickedWt.boundWorkId;
      const summary = cache.overview
        ? allSummaries(cache.overview).find((x) => x.item.workId === clickedWt.boundWorkId)?.item
        : undefined;
      syncAsideWorkAnchor({
        workId: clickedWt.boundWorkId,
        roomId: summary?.roomId ?? curRoomId,
        revision: summary?.revision ?? 1,
        objective: summary ? workDisplayTitle(summary, 48) : clickedWt.boundWorkId,
      });
    } else {
      syncAsideWorkAnchor(undefined);
    }
  }

  fetchingDelivery = true;
  const fetchSeq = ++deliveryFetchSeq;
  try {
    const [overview, wtRes] = await Promise.all([
      api.tool<WorkOverview>("work_overview", { roomId: curRoomId }),
      api.worktrees(),
    ]);
    if (fetchSeq !== deliveryFetchSeq || !ui.connected || ui.selection.kind !== "room" || room().id !== curRoomId) return;
    cache.roomId = curRoomId;
    cache.overview = overview;
    cache.worktrees = wtRes.worktrees.filter((w) => w.status !== "archived");
    const activeWtIds = new Set(cache.worktrees.map((w) => w.id));
    for (const id of liveGitChecks.keys()) {
      if (!activeWtIds.has(id)) liveGitChecks.delete(id);
    }
    revalidateReaderTabs({ activeWorktreeIds: activeWtIds });
    lastSidebarCursor = deliveryDirtyKey(curRoomId);

    const list = allSummaries(overview);
    // Detect invalid/revoked explicit deep-link workId so URL scrubs cleanly without leaking titles (`DTS-P-UX-14`).
    const requestedMissingWork =
      intent.kind === "work" && Boolean(intent.workId) && !list.some((x) => x.item.workId === intent.workId);
    // Single authoritative target resolution (`contract-check`):
    const resolved = resolveDeliveryTarget(list, intent);
    if (resolved.workId !== mountedInlineWork?.workId) {
      lockInlineForSwitch();
    }
    ui.selectedWorkId = resolved.workId;
    ui.selectedWorktreeId = resolved.worktreeId;
    selectedWorktreeMode = resolved.mode;
    if (requestedMissingWork) {
      syncUrlFromState("replace");
      toast(zh ? "该工作链接已失效或不可访问，已切换至当前可用视图。" : "That work link is no longer available.", "error");
    } else if (intent.kind !== "auto") {
      syncUrlFromState("replace");
    }

    paintSidebarFromCache();
    renderDeliveryQueue(list, Boolean(resolved.worktreeId));

    // Do NOT mutate cache.work/audit/brief/diff/teamReview until ALL fetches below succeed and pass `isStillCurrent()` (`P0 contract-check`)!
    const selectedWorkId = resolved.workId;
    const selectedWtId = resolved.worktreeId;
    const selectedMode = resolved.mode;
    const isStillCurrent = () =>
      fetchSeq === deliveryFetchSeq &&
      ui.connected &&
      ui.selection.kind === "room" &&
      room().id === curRoomId &&
      ui.selectedWorkId === selectedWorkId &&
      ui.selectedWorktreeId === selectedWtId;

    const [workData, auditData, briefData, diffData] = await Promise.all([
      selectedWorkId ? api.tool<Work>("work_get", { workId: selectedWorkId }).catch(() => undefined) : Promise.resolve(undefined),
      selectedWorkId ? api.auditProjection(selectedWorkId, "both").catch(() => undefined) : Promise.resolve(undefined),
      selectedWorkId
        ? api.handoffBrief({ workId: selectedWorkId }).catch(() => undefined)
        : curRoomId
          ? api.handoffBrief({ roomId: curRoomId }).catch(() => undefined)
          : Promise.resolve(undefined),
      selectedWtId ? api.worktreeDiff(selectedWtId).catch(() => undefined) : Promise.resolve(undefined),
    ]);

    // Strict async response verification (`contract-check` & `contract-check`): discard late responses if target shifted!
    if (!isStillCurrent()) return;
    if (workData && workData.workId !== selectedWorkId) return;
    if (auditData && (auditData.workId !== selectedWorkId || (workData && auditData.revision !== workData.revision))) return;
    if (diffData && diffData.worktreeId !== selectedWtId) return;

    // Fetch optional team_outcome BEFORE touching any DOM panel so slow team_outcome can NEVER
    // cause split-screen tearing or overwrite a later work's Diff/Handoff panels (`contract-check`).
    const teamReviewArgs = workData && ui.snapshot?.modules?.includes("team") ? reviewArgs(workData) : undefined;
    const teamReviewData = teamReviewArgs
      ? await api.tool<TeamOutcome>("team_outcome", teamReviewArgs).catch(() => undefined)
      : undefined;
    if (!isStillCurrent()) return;

    cache.work = workData;
    cache.audit = auditData;
    cache.brief = briefData;
    cache.diff = diffData;
    cache.teamReview = teamReviewData;
    lastDeliveryCursor = `${deliveryDirtyKey(curRoomId)}|${ui.selectedWorkId}|${ui.selectedWorktreeId}|${language()}`;

    // Record live Git check separately from registry lifecycle status (`contract-check`) — never fake "clean" on unchecked trees!
    if (diffData) {
      liveGitChecks.set(diffData.worktreeId, {
        dirty: diffData.dirty,
        aheadOfBase: diffData.aheadOfBase,
        workdirBusy: diffData.workdirBusy,
        headCommit: diffData.headCommit,
        observedAt: diffData.observedAt,
      });
      paintSidebarFromCache();
    }

    // If a work became unavailable or suspended/revoked, purge its cached drafts and revalidate immediately (`contract-check`)
    if (selectedWorkId && !workData) {
      purgeWorkDrafts(selectedWorkId);
      revalidateReaderTabs({ revokedWorkIds: new Set([selectedWorkId]) });
      syncAsideContextOnRender(undefined, selectedWorkId);
    } else if (workData) {
      syncAsideWorkAnchor({
        workId: workData.workId,
        roomId: workData.roomId,
        revision: workData.revision,
        objective: workData.objective,
      });
      syncAsideContextOnRender({
        workId: workData.workId,
        revision: workData.revision,
        state: workData.state,
        control: workData.control,
        logLength: workData.log?.length,
        steps: workData.steps.map((s) => ({ id: s.id, status: s.status })),
      });
    } else {
      syncAsideWorkAnchor(undefined);
    }

    // Commit Queue, Empty State, Audit, Inline Work, and Handoff Brief synchronously in a single frame (zero awaits -> zero tearing!).
    // Re-render sidebar + queue here too so a language toggle during Fetch #2 NEVER leaves stale-language queue cards!
    paintSidebarFromCache();
    renderDeliveryQueue(list, Boolean(selectedWtId));
    bindDeliveryAsideAnchor();
    const isEmptyDelivery = !list.length && !selectedWtId;
    renderEmptyDeliveryState(isEmptyDelivery);
    renderAuditAndWorkPanels(workData, auditData, teamReviewData, intent.kind === "work", isEmptyDelivery);
    renderHandoffBriefPanel(briefData, workData);
    await renderDiffPanel(diffData, selectedWorkId, selectedWtId, selectedMode, targetFile, targetLine, isStillCurrent, isEmptyDelivery);
  } catch (err) {
    if (fetchSeq === deliveryFetchSeq) {
      if (mountedInlineWork && mountedInlineWork.workId === ui.selectedWorkId) {
        mountedInlineWork.switchEpoch = inlineSwitchEpoch;
        unlockInlineMount(mountedInlineWork.workId, mountedInlineWork.revision, inlineSwitchEpoch);
      }
      toast(localizeErrorMessage(err), "error");
    }
  } finally {
    if (fetchSeq === deliveryFetchSeq) fetchingDelivery = false;
  }
}

export function reRenderDeliveryOnLanguageChange() {
  if (!ui.connected || ui.selection.kind !== "room") return;
  lastSidebarCursor = "";
  lastDeliveryCursor = "";
  if (cache.overview && cache.roomId === room().id) {
    paintSidebarFromCache();
    if (ui.view === "delivery") {
      const list = allSummaries(cache.overview);
      renderDeliveryQueue(list, Boolean(ui.selectedWorktreeId));
      const isEmptyDelivery = !list.length && !ui.selectedWorktreeId;
      renderEmptyDeliveryState(isEmptyDelivery);
      renderAuditAndWorkPanels(cache.work, cache.audit, cache.teamReview, false, isEmptyDelivery);
      renderHandoffBriefPanel(cache.brief, cache.work);
    }
  }
  if (ui.view === "delivery") {
    void renderDeliveryView(true);
  }
}

function renderDeliveryQueue(list: Array<{ group: string; item: WorkSummary }>, hasSelectedWorktree = false) {
  const queueEl = $("deliveryQueue");
  const zh = language() === "zh-CN";
  if (!list.length) {
    lastScrolledQueueWorkId = "";
    queueEl.replaceChildren();
    queueEl.hidden = !hasSelectedWorktree;
    if (hasSelectedWorktree) {
      queueEl.innerHTML = `<div class="dlv-empty-queue"><strong>${tr("No tracked work yet")}</strong><span>${zh ? "当前正在独立查看工作树；需要正式验收时点击「新建工作」。" : "Inspecting an unbound Git worktree. Create tracked work whenever you want formal review and acceptance."}</span></div>`;
    }
    return;
  }
  queueEl.hidden = false;
  const visibleItems = list.slice(0, 12);
  const narrowViewport = window.innerWidth <= 650;
  // BT-UX-02: On 320/390px viewports with multiple works, put the active selected work card first
  // and tuck remaining queue cards into a compact collapsible switcher so the selected work's title,
  // final deliverables, and primary decision actions sit cleanly above the fold.
  const orderedItems =
    narrowViewport && visibleItems.length > 1
      ? [
          ...visibleItems.filter((x) => x.item.workId === ui.selectedWorkId),
          ...visibleItems.filter((x) => x.item.workId !== ui.selectedWorkId),
        ]
      : visibleItems;
  const buildQueueBtn = ({ group, item }: { group: string; item: WorkSummary }, btn: HTMLButtonElement) => {
    const selected = item.workId === ui.selectedWorkId;
    const needsYou = group === "decisions" || group === "blocked" || group === "affected";
    btn.className = `dlv-q-card${selected ? " selected" : ""}${needsYou ? " needs-you" : ""}`;
    btn.dataset.queueWork = item.workId;
    const badge = workAction(item) ?? workProgressLabel(item.state);
    const displayTitle = workDisplayTitle(item, narrowViewport ? 88 : 64);
    // UX-POLISH: Omit redundant "rev 1" on first drafts; highlight only genuine rework rounds (revision > 1).
    const revMarkup = item.revision > 1 ? `<small class="dlv-rev-badge">${zh ? `第 ${item.revision} 版` : `Round ${item.revision}`}</small>` : "";
    setHtml(
      btn,
      `<div class="dlv-q-top"><span class="work-tag" data-state="${h(item.state)}">${h(badge)}</span>${revMarkup}</div><strong class="dlv-q-title">${h(displayTitle)}</strong><small class="dlv-q-meta">${h(stepCount(item.steps))}${item.unreadDelivery ? ` · ${zh ? "新交付" : "New"}` : ""}</small>`,
    );
    btn.onclick = () => {
      ui.selectedWorkId = item.workId;
      syncAsideWorkAnchor({
        workId: item.workId,
        roomId: item.roomId,
        revision: item.revision,
        objective: workDisplayTitle(item, 48),
      });
      void renderDeliveryView(true, undefined, undefined, { kind: "work", workId: item.workId });
      if (window.innerWidth <= 650) {
        requestAnimationFrame(() => {
          document.getElementById("deliveryAuditPanel")?.scrollIntoView({ behavior: "auto", block: "nearest" });
        });
      }
    };
  };

  if (narrowViewport && orderedItems.length > 1) {
    const primary = orderedItems[0]!;
    const rest = orderedItems.slice(1);
    const specs = [
      {
        key: `q-mobile-active:${primary.item.workId}`,
        create: () => {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "dlv-q-card";
          btn.setAttribute("role", "listitem");
          return btn;
        },
        update: (node: Element) => buildQueueBtn(primary, node as HTMLButtonElement),
      },
      {
        key: "q-mobile-others",
        create: () => {
          const details = document.createElement("details");
          details.className = "dlv-queue-other";
          const summary = document.createElement("summary");
          const wrap = document.createElement("div");
          wrap.className = "dlv-queue-other-list";
          details.append(summary, wrap);
          return details;
        },
        update: (node: Element) => {
          const details = node as HTMLDetailsElement;
          const summary = details.firstElementChild as HTMLElement;
          const wrap = details.lastElementChild as HTMLElement;
          summary.textContent = zh
            ? `切换其他交付（${rest.length} 项）`
            : `Switch delivery (${rest.length} more)`;
          syncKeyedChildren(
            wrap,
            rest.map((entry) => ({
              key: `q:${entry.item.workId}`,
              create: () => {
                const btn = document.createElement("button");
                btn.type = "button";
                btn.className = "dlv-q-card";
                btn.setAttribute("role", "listitem");
                return btn;
              },
              update: (child) => buildQueueBtn(entry, child as HTMLButtonElement),
            })),
          );
        },
      },
    ];
    syncKeyedChildren(queueEl, specs);
  } else {
    syncKeyedChildren(
      queueEl,
      orderedItems.map((entry) => ({
        key: `q:${entry.item.workId}`,
        create: () => {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "dlv-q-card";
          btn.setAttribute("role", "listitem");
          return btn;
        },
        update: (node) => buildQueueBtn(entry, node as HTMLButtonElement),
      })),
    );
  }
  // ux-check: On wide (>650px) horizontal queues, scroll a newly selected card into full view
  // ONLY when `ui.selectedWorkId` actually changes so background SSE refreshes never hijack manual horizontal scroll.
  if (ui.selectedWorkId && ui.selectedWorkId !== lastScrolledQueueWorkId && queueEl.offsetParent !== null) {
    lastScrolledQueueWorkId = ui.selectedWorkId;
    if (window.innerWidth > 650 && queueEl.scrollWidth > queueEl.clientWidth) {
      const selectedCard = queueEl.querySelector<HTMLElement>(".dlv-q-card.selected");
      if (selectedCard) {
        selectedCard.scrollIntoView({ behavior: "auto", inline: "nearest", block: "nearest" });
        const qr = queueEl.getBoundingClientRect();
        const cr = selectedCard.getBoundingClientRect();
        if (cr.left < qr.left) {
          queueEl.scrollLeft -= qr.left - cr.left + 4;
        } else if (cr.right > qr.right) {
          queueEl.scrollLeft += cr.right - qr.right + 4;
        }
      }
    }
  }
}

function consensusLabel(consensus: string, zh: boolean): string {
  const map: Record<string, [string, string]> = {
    passed: ["Passed", "审阅通过"],
    partial_confirmed: ["Partially confirmed", "部分确认"],
    changes_requested: ["Changes requested", "要求修改"],
    overruled_changes: ["Owner overruled changes", "所有者已驳回异议"],
    gap: ["Evidence gap", "缺少证据"],
    pending: ["Awaiting review", "待审阅"],
    not_submitted: ["Not submitted", "未提交"],
    cancelled: ["Cancelled", "已取消"],
    failed: ["Failed", "执行失败"],
    unreviewed: ["Unreviewed", "尚未复核"],
    accepted_without_review: ["Accepted by owner", "所有者已直接签收"],
  };
  return map[consensus]?.[zh ? 1 : 0] ?? consensus.replaceAll("_", " ");
}

function seatStatusLabel(status: AuditSeatVerdictView["status"], zh: boolean): string {
  const map: Record<AuditSeatVerdictView["status"], [string, string]> = {
    confirmed: ["Confirmed", "复核通过"],
    changes_requested: ["Changes requested", "要求修改"],
    gap: ["Gap", "缺少证据"],
    unmentioned: ["Unmentioned", "未覆盖"],
    in_review: ["In review", "审阅中"],
    waiting_upstream: ["Waiting on upstream", "等待上游"],
    not_started: ["Not started", "未开始"],
    pending: ["Pending", "待审阅"],
  };
  return map[status][zh ? 1 : 0];
}

function renderEmptyDeliveryState(isEmpty: boolean) {
  const host = $("deliveryView");
  const emptyEl = $("deliveryEmptyState");
  const refreshBtn = $("dlvRefreshBtn");
  const newWorkBtn = $("dlvNewWorkBtn");
  const hasWork = Boolean(ui.snapshot?.modules?.includes("work"));
  if (!isEmpty) {
    delete host.dataset.emptyState;
    emptyEl.hidden = true;
    clearHtmlCache(emptyEl);
    emptyEl.replaceChildren();
    refreshBtn.hidden = !hasWork;
    newWorkBtn.hidden = !hasWork;
    return;
  }

  // ux-check: Hide top header "+ New work" during empty state so only ONE clear primary CTA appears.
  host.dataset.emptyState = "true";
  refreshBtn.hidden = true;
  newWorkBtn.hidden = true;
  emptyEl.hidden = false;

  const zh = language() === "zh-CN";
  const currentRoom = room();
  const members = currentRoom.members.map((id) => session(id)).filter((s): s is NonNullable<typeof s> => Boolean(s));
  const writable = members.filter((s) => s.enabled && s.writable);
  const realWritable = writable.filter((s) => !s.demo);
  const demoWritable = writable.filter((s) => s.demo);

  let title: string;
  let body: string;
  let primaryLabel: string;
  let primaryAction: "members" | "new-work";
  let secondaryLabel = "";
  let secondaryAction: "demo" | "members" | "" = "";

  if (!writable.length) {
    title = zh ? "先接入会话，再发起交付" : "Connect a session to start deliveries";
    body = !members.length
      ? zh
        ? "这个房间还没有成员。先接入一个本地智能体会话，即可派发可追踪工作、并行审阅并查看实时 Diff。"
        : "This room has no members yet. Add a local agent session to assign tracked deliverables, run independent reviews, and inspect live diffs."
      : zh
        ? "当前房间内的成员均处于只读或暂停接收状态。请先添加可写入的本地会话或开启接收，再派发工作。"
        : "Members in this room are currently read-only or paused. Add a writable session or turn on receiving before creating work.";
    primaryLabel = zh ? "＋ 添加成员" : "＋ Add members";
    primaryAction = "members";
    if (!members.length) {
      secondaryLabel = zh ? "体验演示协作" : "Watch a demo";
      secondaryAction = "demo";
    }
  } else if (realWritable.length > 0) {
    title = zh ? "已接入成员，准备发起首项交付" : "Ready for your first tracked delivery";
    body = zh
      ? `当前房间已有 ${realWritable.length} 个本地会话就绪。点击「新建工作」正式派发可审阅交付与工作树隔离任务，或先在下方输入消息讨论需求。`
      : `${realWritable.length} local session${realWritable.length === 1 ? " is" : "s are"} ready in this room. Create a tracked work item to assign deliverables and review diffs, or send a message below to discuss first.`;
    primaryLabel = zh ? "＋ 新建工作" : "＋ New work";
    primaryAction = "new-work";
  } else {
    title = zh ? "演示成员已就绪，可体验交付流程" : "Studio cast ready for your first delivery";
    body = zh
      ? `当前房间已载入 ${demoWritable.length} 名演示成员。你可以直接「新建工作」体验派发与审阅，或接入真实本地会话开展代码协作。`
      : `${demoWritable.length} Studio demo session${demoWritable.length === 1 ? " is" : "s are"} loaded here. Create a tracked work item to try delivery & review, or add a local session for real code edits.`;
    primaryLabel = zh ? "＋ 新建工作" : "＋ New work";
    primaryAction = "new-work";
    secondaryLabel = zh ? "接入本地会话" : "Add local session";
    secondaryAction = "members";
  }

  setHtml(
    emptyEl,
    `<div class="dlv-empty-body">
      <h3>${h(title)}</h3>
      <p>${h(body)}</p>
      <div class="dlv-empty-actions">
        <button type="button" class="button primary" data-dlv-empty-action="${primaryAction}">${h(primaryLabel)}</button>
        ${secondaryLabel ? `<button type="button" class="button secondary" data-dlv-empty-action="${secondaryAction}">${h(secondaryLabel)}</button>` : ""}
      </div>
    </div>`,
  );
  for (const btn of emptyEl.querySelectorAll<HTMLButtonElement>("[data-dlv-empty-action]")) {
    btn.onclick = () => {
      const action = btn.dataset.dlvEmptyAction;
      if (action === "new-work") {
        saveMountedInlineDraft();
        openCreateCb?.(room().id);
      } else if (action === "members") {
        document.getElementById("addMember")?.click();
      } else if (action === "demo") {
        document.getElementById("demoCollaboration")?.click();
      }
    };
  }
}

function renderAuditAndWorkPanels(
  work?: Work,
  audit?: AuditProjectionResponse,
  teamReview?: TeamOutcome,
  explicitOpen = false,
  isEmptyDelivery = false,
) {
  const panel = $("deliveryAuditPanel");
  const detailsWrap = $<HTMLDetailsElement>("deliveryWorkDetails");
  const detailsSummary = $("deliveryWorkDetailsSummary");
  const inlineHost = $("deliveryInlineWork");
  const zh = language() === "zh-CN";

  if (!work || !audit) {
    saveMountedInlineDraft();
    inlineSwitchEpoch += 1;
    // ux-check: Never show ghost "Select a work item above or pick a Git worktree on the left" when no work is selected!
    panel.hidden = true;
    clearHtmlCache(panel);
    panel.replaceChildren();
    panel.parentElement?.classList.toggle("single-col", !isEmptyDelivery);
    detailsWrap.hidden = true;
    inlineHost.replaceChildren();
    mountedInlineWork = null;
    inlineReadSources = undefined;
    clearInlineMountDataset();
    const errEl = document.getElementById("deliveryWorkError");
    if (errEl) {
      errEl.hidden = true;
      errEl.textContent = "";
    }
    return;
  }
  panel.hidden = false;
  panel.parentElement?.classList.remove("single-col");

  // Blind review progress notice (`UX-B3-04`): NEVER leak first-person "Your blind review is submitted" into Owner UI
  // (direct or coordinator-delegated); prefer `blindRedacted` to distinguish privileged owner vs peer blind seat.
  const hasSubmittedBlind = audit.candidates.some((c) =>
    c.currentVerdicts.some(
      (v) =>
        !v.blindRedacted &&
        !["pending", "in_review", "waiting_upstream", "not_started"].includes(v.status),
    ),
  );
  const hasBlindRedacted = audit.candidates.some((c) => c.currentVerdicts.some((v) => v.blindRedacted));
  const hasConcealedOrPendingBlind =
    hasBlindRedacted ||
    (work.steps.some((s) => s.reviewMode === "blind" && s.attempt?.items?.length) &&
      work.steps.some((s) => s.reviewMode === "blind" && ["assignment_sent", "dispatching", "queued", "held", "pending"].includes(s.status)));
  const isOwnerView = !hasBlindRedacted;
  const blindNoticeHtml =
    !audit.accepted && hasSubmittedBlind && hasConcealedOrPendingBlind
      ? isOwnerView
        ? `<div class="work-blind-submitted" data-blind-progress-notice role="status"><strong>${zh ? "盲审进行中" : "Blind review in progress"}</strong><p>${zh ? "已有盲审席位提交评审；其余盲审席位在完成或所有者验收前保持保密。" : "One or more blind review seats have submitted; peer blind reviews remain concealed until completion or owner acceptance."}</p></div>`
        : `<div class="work-blind-submitted" data-blind-submitted-notice role="status"><strong>${zh ? "本席盲审已提交" : "Blind review submitted"}</strong><p>${zh ? "已提交的盲审席位无需重复操作；他席评审或所有者验收正在保密进行中。" : "Your blind review is submitted; peer blind review or owner acceptance is in progress (no further action needed)."}</p></div>`
      : "";

  const acceptanceBadge = audit.accepted
    ? `<span class="work-tag" data-state="completed">${zh ? "已验收 · 生效中" : "Accepted (active)"}</span>`
    : audit.acceptanceStatus === "suspended"
      ? `<span class="work-tag" data-state="suspended">${zh ? "验收已暂停" : "Acceptance suspended"}</span>`
      : `<span class="work-tag" data-state="${h(audit.state)}">${h(workProgressLabel(audit.state))}</span>`;

  const candidateTechRows: string[] = [];

  // ux-check: Surface visible review conclusion & limitations directly above the fold on Delivery acceptance
  // (3-second decision at a glance; handles EN/ZH, long conclusions, multi-seat conflicts, blind concealment,
  // and withdrawn/suspended states without ever promoting stale verdicts).
  type VisibleSeatSummary = {
    candidateTitle: string;
    producerAttemptId: string;
    verdict: AuditSeatVerdictView;
    who: string;
    conclusion: string;
    originals: Array<{ ref: string; attemptId: string; name: string; rawName: string; contentHash?: string }>;
  };
  const visibleSeatSummaries: VisibleSeatSummary[] = [];
  const stepOutputFallback = (stepId: string, attemptId?: string): string => {
    const step = work.steps.find((s) => s.id === stepId);
    const att =
      (attemptId ? work.attempts.find((a) => a.id === attemptId) : undefined) ??
      (step?.current ? work.attempts.find((a) => a.id === step.current) : undefined) ??
      step?.attempt;
    if (!att?.items?.length) return "";
    const parts: string[] = [];
    for (const it of att.items) {
      if (it.sharedVersion?.status === "unavailable") continue;
      if (it.text?.trim()) parts.push(it.text.trim());
    }
    return parts.join("\n").trim();
  };

  for (const cand of audit.candidates) {
    const refToName = new Map<string, string>();
    for (const it of cand.items) {
      if (!it.folded) refToName.set(it.ref, humanizeDeliverableName(it.name, zh));
    }
    for (const v of cand.currentVerdicts) {
      if (
        v.blindRedacted ||
        v.detailsRedacted ||
        v.stale ||
        !["confirmed", "changes_requested", "gap"].includes(v.status)
      ) {
        continue;
      }
      const who = v.reviewerAlias ? `@${v.reviewerAlias}` : senderName(v.reviewerSessionId);
      const fallbackNotes = [
        v.reviewGap ? `${zh ? "证据缺口：" : "Gap: "}${v.reviewGap}` : "",
        ...v.changeRequests.map((cr) => cr.reason),
        ...(v.attestations ?? []).map((a) => a.note ?? "").filter(Boolean),
      ]
        .filter(Boolean)
        .join("\n");
      const conclusion = (v.conclusionSummary || stepOutputFallback(v.reviewStepId, v.reviewAttemptId) || fallbackNotes).trim();
      const origs: VisibleSeatSummary["originals"] = [];
      const seenOrigRefs = new Set<string>();
      for (const item of cand.items) {
        if (item.folded || seenOrigRefs.has(item.ref)) continue;
        seenOrigRefs.add(item.ref);
        origs.push({
          ref: item.ref,
          attemptId: cand.producerAttemptId ?? "",
          name: humanizeDeliverableName(item.name, zh),
          rawName: item.name,
          contentHash: item.contentHash,
        });
      }
      for (const ro of v.reviewOutputs ?? []) {
        if (seenOrigRefs.has(ro.ref)) continue;
        seenOrigRefs.add(ro.ref);
        origs.push({
          ref: ro.ref,
          attemptId: v.reviewAttemptId ?? "",
          name: humanizeDeliverableName(ro.name, zh),
          rawName: ro.name,
          contentHash: ro.contentHash,
        });
      }
      visibleSeatSummaries.push({
        candidateTitle: cand.producerStepTitle || cand.producerStepId,
        producerAttemptId: cand.producerAttemptId ?? "",
        verdict: v,
        who,
        conclusion,
        originals: origs,
      });
    }
  }

  const hasConfirmedSeat = visibleSeatSummaries.some((s) => s.verdict.status === "confirmed");
  const hasDissentSeat = visibleSeatSummaries.some(
    (s) => s.verdict.status === "changes_requested" || s.verdict.status === "gap",
  );
  const hasConflictSeats = hasConfirmedSeat && hasDissentSeat;
  const isWithdrawnOrSuspended = audit.control === "cancelled" || audit.acceptanceStatus === "suspended";

  const formatConclusionBody = (text: string, status: string): string => {
    const clean = text.trim();
    if (!clean) {
      if (status === "changes_requested") {
        return `<p class="inspector-caption">${zh ? "复核席位已提出修改意见，可点击下方原件查看详情。" : "Review seat requested changes; open the originals below to inspect details."}</p>`;
      }
      if (status === "gap") {
        return `<p class="inspector-caption">${zh ? "复核席位已标记证据缺口，可点击下方原件查看详情。" : "Review seat flagged an evidence gap; open the originals below to inspect details."}</p>`;
      }
      return `<p class="inspector-caption">${zh ? "复核席位已提交确认，可点击下方原件查看详情。" : "Review seat submitted its confirmation; open the originals below to inspect details."}</p>`;
    }
    const structured = parseStructuredJsonConclusion(clean, zh);
    if (structured) {
      const rowsHtml = structured.rows
        .map((row) =>
          row.label
            ? `<div class="dlv-conclusion-row"><span class="dlv-conclusion-key">${h(row.label)}</span><span class="dlv-conclusion-val">${h(row.value)}</span></div>`
            : `<div class="dlv-conclusion-row"><span class="dlv-conclusion-val">${h(row.value)}</span></div>`,
        )
        .join("");
      return `<div class="dlv-conclusion-text dlv-conclusion-structured" data-conclusion-format="structured-json">${rowsHtml}</div><details class="dlv-conclusion-more"><summary>${zh ? "查看原始 JSON 载荷" : "Inspect raw JSON payload"}</summary><pre class="dlv-conclusion-full dlv-conclusion-raw">${h(structured.rawPretty)}</pre></details>`;
    }
    const plain = stripPlainMarkdown(clean);
    const prose = formatProseConclusion(clean, 260);
    const bodyHtml = prose.paragraphs.length
      ? prose.paragraphs.map((p) => `<p class="dlv-conclusion-para">${h(p)}</p>`).join("")
      : `<p class="dlv-conclusion-para">${h(plain)}</p>`;
    if (!prose.truncated) {
      return `<div class="dlv-conclusion-text">${bodyHtml}</div>`;
    }
    return `<div class="dlv-conclusion-text">${bodyHtml}</div><details class="dlv-conclusion-more"><summary>${zh ? "展开完整结论与限制" : "Show full conclusion & limitations"}</summary><div class="dlv-conclusion-full">${h(clean)}</div></details>`;
  };

  const artifactKindSvg = (rawName: string, isReview = false): string => {
    if (isReview || /verdict|review|check|audit/i.test(rawName)) {
      return `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 3h7l4 4v10a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z"/><path d="m7.5 11.5 1.8 1.8 3.5-3.8"/></svg>`;
    }
    if (/\.(?:ts|tsx|js|jsx|mjs|py|rs|go|css|json|sql|sh|patch|diff)$/i.test(rawName)) {
      return `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="m7 7-3 3 3 3m6-6 3 3-3 3M11.5 5l-3 10"/></svg>`;
    }
    return `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 3h7l4 4v10a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z"/><path d="M7 10h6M7 13.5h4"/></svg>`;
  };
  const lookupItemMeta = (ref: string, attemptId?: string) => {
    const att = attemptId ? work.attempts.find((a) => a.id === attemptId) : undefined;
    const found =
      att?.items?.find((it) => it.ref === ref) ??
      work.steps.flatMap((s) => s.attempt?.items ?? []).find((it) => it.ref === ref);
    return found;
  };
  const renderDeliverableButton = (o: {
    ref: string;
    attemptId: string;
    name: string;
    rawName: string;
    contentHash?: string;
    isReview?: boolean;
  }): string => {
    const meta = lookupItemMeta(o.ref, o.attemptId);
    const sizeText = meta?.file?.byteSize ? formatBytes(meta.file.byteSize) : "";
    const kindText = o.isReview
      ? zh ? "复核记录" : "Review record"
      : meta?.patch
        ? zh ? "代码补丁" : "Patch"
        : meta?.file
          ? zh ? "交付文件" : "Deliverable file"
          : zh ? "交付文档" : "Deliverable";
    const subline = [kindText, sizeText || (zh ? "点击阅读" : "Click to read")].filter(Boolean).join(" · ");
    return `<button type="button" class="dlv-output-chip dlv-artifact-card" data-artifact-tier="final" data-open-orig-ref="${h(o.ref)}" data-open-orig-attempt="${h(o.attemptId)}" data-open-orig-name="${h(o.rawName)}" data-open-orig-hash="${h(o.contentHash ?? "")}" title="${h(o.contentHash ? `${o.rawName} · SHA-256 ${o.contentHash}` : o.rawName)}"><span class="dlv-artifact-icon" aria-hidden="true">${artifactKindSvg(o.rawName, o.isReview)}</span><span class="dlv-artifact-body"><span class="dlv-artifact-title">${h(o.name)}</span><span class="dlv-artifact-meta">${h(subline)}</span></span><span class="dlv-artifact-open" aria-hidden="true">↗</span></button>`;
  };
  const humanVerificationStatus = (covered: number, total: number): string => {
    if (total <= 0) return zh ? "暂无提交产物" : "No deliverables yet";
    if (covered >= total) return zh ? `全部 ${total} 项产物已核验` : `All ${total} deliverables verified`;
    if (covered > 0) return zh ? `已核验 ${covered}/${total} 项产物` : `${covered} of ${total} verified`;
    return zh ? `待核验（共 ${total} 项）` : `Awaiting verification (${total})`;
  };

  const heroRenderedOrigRefs = new Set<string>();
  const conclusionHeroHtml = (() => {
    if (isWithdrawnOrSuspended) {
      const msg =
        audit.control === "cancelled"
          ? zh
            ? "该工作已取消，历史审阅结论不再作为当前有效放行依据。"
            : "This work was cancelled; prior review verdicts are no longer active for acceptance."
          : zh
            ? "当前验收已暂停或撤回，请先核对最新变更与原件后再做决定。"
            : "Acceptance is currently suspended or withdrawn; review the latest updates and originals before deciding.";
      return `<section class="dlv-conclusion-card is-withdrawn" data-review-conclusion-summary data-conclusion-state="withdrawn" role="status"><div class="dlv-conclusion-head"><strong>${zh ? "状态提醒" : "Status notice"}</strong><span class="work-tag" data-state="suspended">${zh ? "非有效放行态" : "Not active"}</span></div><p class="dlv-conclusion-text">${h(msg)}</p></section>`;
    }
    if (!visibleSeatSummaries.length) return "";
    const conflictPill = hasConflictSeats
      ? `<span class="work-tag dlv-conclusion-conflict" data-state="changes_requested">${zh ? "审阅意见存在分歧" : "Conflicting verdicts"}</span>`
      : "";
    const itemsMarkup = visibleSeatSummaries
      .map((s) => {
        const v = s.verdict;
        const uniqueHeroOrigs = s.originals.filter((o) => {
          if (heroRenderedOrigRefs.has(o.ref)) return false;
          heroRenderedOrigRefs.add(o.ref);
          return true;
        });
        const origChips = uniqueHeroOrigs.length
          ? `<div class="dlv-artifact-group" data-artifact-group="final"><div class="dlv-artifact-group-head"><span>${zh ? `最终交付产物 (${uniqueHeroOrigs.length})` : `Final deliverables (${uniqueHeroOrigs.length})`}</span><small>${zh ? "点击在右侧阅读器打开" : "Click to inspect in Reader"}</small></div><div class="dlv-output-list dlv-conclusion-originals">${uniqueHeroOrigs
              .map((o) => renderDeliverableButton({ ...o, isReview: o.attemptId === (v.reviewAttemptId ?? "") }))
              .join("")}</div></div>`
          : "";
        return `<div class="dlv-conclusion-item" data-seat-status="${h(v.status)}">
          <div class="dlv-conclusion-meta">
            <strong>${h(v.reviewStepTitle || v.reviewStepId)}</strong>
            <small${s.who.startsWith("@") ? ' class="handle-token" dir="ltr"' : ""}>${h(s.who)}</small>
            <span class="work-tag" data-state="${h(v.status)}">${h(seatStatusLabel(v.status, zh))}</span>
            ${v.overrideChanges ? `<span class="dlv-override-badge">${zh ? "所有者已驳回异议" : "Owner overruled"}</span>` : ""}
          </div>
          ${formatConclusionBody(s.conclusion, v.status)}
          ${origChips}
        </div>`;
      })
      .join("");
    return `<section class="dlv-conclusion-card${hasConflictSeats ? " has-conflict" : ""}" data-review-conclusion-summary data-conclusion-state="${hasConflictSeats ? "conflict" : "ready"}">
      <div class="dlv-conclusion-head">
        <strong>${zh ? "复核结论与限制" : "Review conclusion & limitations"}</strong>
        ${conflictPill}
      </div>
      ${itemsMarkup}
    </section>`;
  })();

  const displayTitle = work.title ? workDisplayTitle(work) : workDisplayTitle(work, 120);

  const candidatesHtml = audit.candidates.length
    ? audit.candidates
        .map((cand) => {
          const refToName = new Map<string, string>();
          for (const it of cand.items) {
            if (!it.folded) refToName.set(it.ref, humanizeDeliverableName(it.name, zh));
          }
          for (const item of cand.items) {
            if (item.contentHash && !item.folded) {
              candidateTechRows.push(`<div><dt>${h(item.name)} (SHA-256)</dt><dd>${h(item.contentHash)}</dd></div>`);
            }
          }
          // UX-POLISH & delivery layering: strictly separate final/current deliverables from folded/intermediate drafts.
          const remainingFinal = cand.items.filter((item) => !item.folded && !heroRenderedOrigRefs.has(item.ref));
          const foldedIntermediate = cand.items.filter((item) => item.folded);
          const itemsHtml =
            (remainingFinal.length
              ? `<div class="dlv-artifact-group" data-artifact-group="final"><div class="dlv-artifact-group-head"><span>${zh ? `交付产物 (${remainingFinal.length})` : `Deliverables (${remainingFinal.length})`}</span><small>${zh ? "点击阅读原件" : "Click to read"}</small></div><div class="dlv-output-list">${remainingFinal
                  .map((item) =>
                    renderDeliverableButton({
                      ref: item.ref,
                      attemptId: cand.producerAttemptId ?? "",
                      name: humanizeDeliverableName(item.name, zh),
                      rawName: item.name,
                      contentHash: item.contentHash,
                    }),
                  )
                  .join("")}</div></div>`
              : "") +
            (foldedIntermediate.length
              ? `<details class="dlv-intermediate-drawer" data-artifact-tier="intermediate"><summary>${zh ? `过程/折叠产物 (${foldedIntermediate.length})` : `Intermediate / folded items (${foldedIntermediate.length})`}</summary><div class="dlv-output-list">${foldedIntermediate
                  .map(
                    (item) =>
                      `<span class="dlv-output-chip folded" data-artifact-tier="intermediate">${h(humanizeDeliverableName(item.name, zh))} (${zh ? "已折叠" : "folded"})</span>`,
                  )
                  .join("")}</div></details>`
              : "");

          const verdictsHtml = cand.currentVerdicts.length
            ? cand.currentVerdicts
                .map((v) => {
                  if (v.blindRedacted) {
                    return `<div class="dlv-verdict redacted" data-blind-redacted="true"><strong>${h(v.reviewStepTitle || v.reviewStepId)}</strong><span class="work-tag" data-state="pending">${zh ? "盲审进行中（保密）" : "Blind review in progress"}</span></div>`;
                  }
                  const who = v.reviewerAlias ? `@${v.reviewerAlias}` : senderName(v.reviewerSessionId);
                  const atts = (v.attestations ?? [])
                    .map((a) => {
                      const rawTarget = a.ref.split("/").pop() ?? a.ref;
                      const targetName = refToName.get(a.ref) ?? humanizeDeliverableName(rawTarget, zh);
                      const prefix = a.verdict === "confirmed" ? "✓" : a.verdict === "needs_changes" ? "✕" : "?";
                      const statusHint =
                        a.verdict === "confirmed"
                          ? zh
                            ? "已核验"
                            : "Confirmed"
                          : a.verdict === "needs_changes"
                            ? zh
                              ? "需修改"
                              : "Needs changes"
                            : zh
                              ? "缺证据"
                              : "Gap";
                      return `<span class="dlv-att-chip" data-att-verdict="${h(a.verdict)}" title="${h(`${targetName} · ${statusHint}${a.contentHash ? ` · SHA-256 ${a.contentHash}` : ""}`)}">${prefix} ${h(targetName)}</span>`;
                    })
                    .join("");
                  const crs = v.changeRequests
                    .map(
                      (cr) =>
                        `<div class="dlv-cr-item"><p>${h(cr.reason)}</p>${cr.quote ? `<pre class="review-quote">${h(cr.quote)}</pre>` : ""}<button type="button" class="text-button" data-deeplink-ref="${h(cr.ref)}" data-deeplink-attempt="${h(cand.producerAttemptId ?? "")}">${zh ? "直达精确版本原件 ↗" : "Jump to exact version ↗"}</button></div>`,
                    )
                    .join("");
                  const overrideTag = v.overrideChanges
                    ? `<span class="dlv-override-badge">${zh ? "所有者已驳回异议" : "Owner overruled"}</span>`
                    : "";
                  return `<div class="dlv-verdict" data-seat-status="${h(v.status)}">
                    <div class="dlv-verdict-head"><strong>${h(v.reviewStepTitle || v.reviewStepId)}</strong><small${v.reviewerAlias ? ' class="handle-token" dir="ltr"' : ""}>${h(who)}</small><span class="work-tag" data-state="${h(v.status)}">${h(seatStatusLabel(v.status, zh))}</span>${overrideTag}${atts ? `<span class="dlv-att-inline">${atts}</span>` : ""}</div>
                    ${v.reviewGap ? `<p class="dlv-gap-note">${zh ? "证据缺口：" : "Gap: "}${h(v.reviewGap)}</p>` : ""}
                    ${crs}
                  </div>`;
                })
                .join("")
            : `<p class="inspector-caption">${zh ? "暂无独立审阅席位。" : "No review seat assigned yet."}</p>`;

          const staleHtml = cand.historicalVerdicts.length
            ? `<details class="dlv-stale-verdicts"><summary>${zh ? `历史过期审阅（不可放行当前版本）· ${cand.historicalVerdicts.length}` : `Stale / superseded verdicts (cannot pass current candidate) · ${cand.historicalVerdicts.length}`}</summary>${cand.historicalVerdicts
                .map(
                  (hv) =>
                    `<div class="dlv-verdict stale"><strong>${zh ? "已过期" : "Stale"} · ${h(hv.reviewStepTitle || hv.reviewStepId)}</strong><small>${h(seatStatusLabel(hv.status, zh))}</small></div>`,
                )
                .join("")}</details>`
            : "";

          if (cand.candidateDigest) {
            candidateTechRows.push(`<div><dt>${h(cand.producerStepTitle || cand.producerStepId)} · ${zh ? "内容摘要" : "Digest"}</dt><dd>${h(cand.candidateDigest)}</dd></div>`);
          }
          if (cand.producerAttemptId) {
            candidateTechRows.push(`<div><dt>${h(cand.producerStepTitle || cand.producerStepId)} · ${zh ? "执行轮次" : "Attempt"}</dt><dd>${h(cand.producerAttemptId)}</dd></div>`);
          }

          const rawCandTitle = cand.producerStepTitle || cand.producerStepId;
          const sameAsHeading =
            audit.candidates.length === 1 &&
            (rawCandTitle.trim() === displayTitle.trim() ||
              rawCandTitle.trim() === work.objective.trim() ||
              (displayTitle.endsWith("…") && rawCandTitle.trim().startsWith(displayTitle.slice(0, -1).trim())));
          const candHeading = sameAsHeading
            ? zh
              ? "交付候选"
              : "Candidate deliverable"
            : rawCandTitle;

          return `<article class="dlv-candidate" data-consensus="${h(cand.consensus)}">
            <div class="dlv-cand-head">
              <strong>${h(candHeading)}</strong>
              <span class="work-tag" data-state="${h(cand.consensus)}">${h(consensusLabel(cand.consensus, zh))}</span>
              <small class="dlv-verify-status">${h(humanVerificationStatus(cand.coverage.coveredItems, cand.coverage.totalItems))}</small>
            </div>
            ${itemsHtml}
            <div class="dlv-verdicts-list">${verdictsHtml}</div>
            ${staleHtml}
          </article>`;
        })
        .join("")
    : `<p class="inspector-caption">${zh ? "尚无候选产物提交。" : "No candidate outputs submitted yet."}</p>`;

  // Strict intermediate/historical draft separation: surface superseded prior attempts ONLY in a collapsed drawer
  // so brand-new users never mistake a superseded draft for a final deliverable.
  const activeAttemptIds = new Set(work.steps.map((s) => s.current).filter(Boolean));
  const supersededDrafts = work.attempts.filter((a) => !activeAttemptIds.has(a.id) && (a.items?.length ?? 0) > 0);
  const supersededDrawerHtml = supersededDrafts.length
    ? `<details class="dlv-intermediate-drawer" data-artifact-tier="intermediate"><summary>${zh ? `历史过程草稿 (${supersededDrafts.length} 轮旧提交)` : `Intermediate & superseded drafts (${supersededDrafts.length} prior ${supersededDrafts.length === 1 ? "attempt" : "attempts"})`}</summary><div class="dlv-intermediate-list">${supersededDrafts
        .map(
          (a) =>
            `<div class="dlv-intermediate-row"><strong>${h(work.steps.find((s) => s.id === a.stepId)?.title || a.stepId)}</strong><small>${zh ? `旧版修订 ${a.revision}` : `Prior rev ${a.revision}`} · ${h((a.items ?? []).map((it) => humanizeDeliverableName(it.name, zh)).join(", "))}</small></div>`,
        )
        .join("")}</div></details>`
    : "";

  const fullObjective = work.objective.trim();
  const titleEllipsized = displayTitle.endsWith("…") || displayTitle.endsWith("...");
  const titleTruncatedFromObjective =
    Boolean(fullObjective) &&
    !work.title?.trim() &&
    titleEllipsized &&
    fullObjective.length > displayTitle.length + 2;
  const hasDistinctBody =
    Boolean(fullObjective) &&
    (Boolean(work.title?.trim())
      ? fullObjective !== displayTitle
      : !titleEllipsized && fullObjective.length > displayTitle.length + 2);
  const objectivePreview = hasDistinctBody ? formatObjectivePreview(fullObjective, 136) : null;
  const objectiveSubtitle = objectivePreview
    ? objectivePreview.truncated
      ? `<p class="dlv-objective-sub">${h(objectivePreview.preview)}</p><details class="dlv-objective-more"><summary>${zh ? "展开完整目标" : "Full objective"}</summary><p class="dlv-objective-full">${h(fullObjective)}</p></details>`
      : `<p class="dlv-objective-sub">${h(objectivePreview.preview)}</p>`
    : titleTruncatedFromObjective
      ? `<details class="dlv-objective-more"><summary>${zh ? "展开完整目标" : "Full objective"}</summary><p class="dlv-objective-full">${h(fullObjective)}</p></details>`
      : "";
  // UX-POLISH: Hide first-draft "Revision 1" noise; highlight only genuine revision rounds (revision > 1).
  const revisionEyebrow =
    work.revision > 1
      ? `<small class="muted dlv-rev-eyebrow">${zh ? `第 ${work.revision} 版` : `Round ${work.revision}`}</small>`
      : "";

  const dagHost = document.getElementById("deliveryDagPanel");
  const dagHtml = renderWorkDagMarkup(work);
  if (dagHost) {
    dagHost.hidden = !dagHtml;
    setHtml(dagHost, dagHtml);
  }

  setHtml(
    panel,
    `<div class="dlv-panel-head">
        <div>${revisionEyebrow}<h3>${h(displayTitle)}</h3>${objectiveSubtitle}</div>
        <div class="dlv-panel-badges">${acceptanceBadge}</div>
      </div>
      ${blindNoticeHtml}
      ${conclusionHeroHtml}
      ${dagHost ? "" : dagHtml}
      <div class="dlv-candidates">${candidatesHtml}</div>
      ${supersededDrawerHtml}
      <div class="dlv-audit-actions">
        <button type="button" class="button secondary" id="dlvOpenMdBtn">${zh ? "在阅读器打开审阅快照 (MD)" : "Open Audit Markdown in Reader"}</button>
        <div class="dlv-audit-actions-secondary">
          <button type="button" class="text-button" id="dlvCopyMdBtn">${zh ? "复制 Markdown" : "Copy Markdown"}</button>
          <button type="button" class="text-button" id="dlvDownloadMdBtn" data-export-audit-md="true">${zh ? "导出 .md" : "Export .md"}</button>
          <button type="button" class="text-button" id="dlvOpenFullWorkBtn">${zh ? "定位决策与控制 ↓" : "Decisions & controls ↓"}</button>
        </div>
      </div>
      <details class="tech-details"><summary>${tr("Technical details")}</summary><dl>
        <div><dt>${zh ? "工作标识" : "Work reference"}</dt><dd>${h(work.workId)}</dd></div>
        <div><dt>${tr("Revision")}</dt><dd>${work.revision}</dd></div>
        <div><dt>${zh ? "权限版本" : "Access version"}</dt><dd>${audit.policyEpoch}</dd></div>
        <div><dt>${zh ? "记录时间" : "Observed at"}</dt><dd>${h(audit.observedAt)}</dd></div>
        ${candidateTechRows.join("")}
      </dl></details>`,
  );

  // dag-ui: Draw rounded orthogonal SVG connectors & wire node click-to-focus on inline work steps.
  wireWorkDag(dagHost ?? panel, (stepId) => {
    detailsWrap.hidden = false;
    detailsWrap.open = true;
    const stepDetails = inlineHost.querySelector<HTMLDetailsElement>("[data-step-details]");
    if (stepDetails) stepDetails.open = true;
    const stepEl = inlineHost.querySelector<HTMLElement>(`[data-step-id="${CSS.escape(stepId)}"]`);
    if (stepEl) {
      stepEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
      stepEl.classList.add("is-dag-focused");
      window.setTimeout(() => stepEl.classList.remove("is-dag-focused"), 1400);
    }
  });

  // Wire Audit actions
  const mdBtn = panel.querySelector<HTMLButtonElement>("#dlvOpenMdBtn");
  if (mdBtn && audit.markdown) {
    mdBtn.onclick = () => {
      const shortTitle = workDisplayTitle(work, 36);
      // CODEX-UX-C151-C156: Omit redundant first-version `(rev 1)` / `（第 1 版）` on initial drafts; show explicit round only when revision > 1.
      const revSuffix =
        audit.revision > 1 ? (zh ? `（第 ${audit.revision} 版）` : ` (rev ${audit.revision})`) : "";
      openDocumentTab({
        key: `audit:${audit.workId}:${audit.revision}`,
        title: zh
          ? `审阅快照 · ${shortTitle}${revSuffix}.md`
          : `Audit · ${shortTitle}${revSuffix}.md`,
        kind: "markdown",
        text: audit.markdown!,
        workId: audit.workId,
        workRevision: audit.revision,
        returnAnchor: {
          focusEl: mdBtn,
          scrollEl: document.querySelector<HTMLElement>(".workspace-scroll"),
          scrollTop: document.querySelector<HTMLElement>(".workspace-scroll")?.scrollTop ?? 0,
          label: () => (language() === "zh-CN" ? "返回审阅投影" : "Back to audit"),
        },
      });
    };
  }
  const copyMdBtn = panel.querySelector<HTMLButtonElement>("#dlvCopyMdBtn");
  if (copyMdBtn && audit.markdown) {
    copyMdBtn.onclick = () => void copyText(copyMdBtn, audit.markdown!);
  }
  const downloadMdBtn = panel.querySelector<HTMLButtonElement>("#dlvDownloadMdBtn");
  if (downloadMdBtn) {
    const parseDownloadFilename = (header: string | null, fallback: string): string => {
      if (!header) return fallback;
      const star = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/i.exec(header);
      if (star?.[1]) {
        try {
          const decoded = decodeURIComponent(star[1].trim()).replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_");
          if (decoded) return decoded;
        } catch {
          // fall through to quoted filename
        }
      }
      const quoted = /filename\s*=\s*"([^"\r\n]+)"/i.exec(header) ?? /filename\s*=\s*([^;\r\n]+)/i.exec(header);
      if (quoted?.[1]) {
        const cleaned = quoted[1].trim().replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_");
        if (cleaned) return cleaned;
      }
      return fallback;
    };
    const capturedWorkId = audit.workId;
    downloadMdBtn.onclick = async () => {
      downloadMdBtn.disabled = true;
      try {
        const res = await fetch(api.auditMarkdownUrl(capturedWorkId, true), { credentials: "same-origin" });
        if (!res.ok) {
          const payload = (await res.json().catch(() => null)) as { error?: string } | null;
          const fallbackMsg = zh ? "审核快照当前不可用" : "Audit snapshot unavailable";
          throw new Error(payload?.error ? `${fallbackMsg}: ${payload.error}` : fallbackMsg);
        }
        const blob = await res.blob();
        if (!downloadMdBtn.isConnected || ui.selectedWorkId !== capturedWorkId) return;
        const safeId = capturedWorkId.replace(/[^A-Za-z0-9._-]/g, "_");
        const fallbackName = audit.revision > 1 ? `audit-${safeId}-rev${audit.revision}.md` : `audit-${safeId}.md`;
        const filename = parseDownloadFilename(res.headers.get("content-disposition"), fallbackName);
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch (err) {
        if (downloadMdBtn.isConnected) {
          toast(localizeErrorMessage(err), "error");
        }
      } finally {
        if (downloadMdBtn.isConnected) downloadMdBtn.disabled = false;
      }
    };
  }
  // contract-check: Retire second writable modal — focus inline decision controls right inside the single workbench!
  const fullWorkBtn = panel.querySelector<HTMLButtonElement>("#dlvOpenFullWorkBtn");
  if (fullWorkBtn) {
    fullWorkBtn.onclick = () => {
      detailsWrap.hidden = false;
      detailsWrap.open = true;
      detailsWrap.scrollIntoView({ block: "nearest" });
      const targetEl =
        inlineHost.querySelector<HTMLElement>('[data-work-field="note"], [data-work-field="answer"], [data-work="accept"], summary') ??
        detailsSummary;
      targetEl.focus({ preventScroll: true });
    };
  }

  for (const btn of panel.querySelectorAll<HTMLButtonElement>("[data-open-orig-ref], [data-deeplink-ref]")) {
    btn.onclick = () => {
      const ref = btn.dataset.openOrigRef ?? btn.dataset.deeplinkRef!;
      const attemptId = btn.dataset.openOrigAttempt ?? btn.dataset.deeplinkAttempt ?? "";
      const name = btn.dataset.openOrigName ?? ref.split("/").pop() ?? "original";
      const hash = btn.dataset.openOrigHash || undefined;
      const scrollEl = document.querySelector<HTMLElement>(".workspace-scroll");
      const ret: ReturnAnchor = {
        focusEl: btn,
        scrollEl,
        scrollTop: scrollEl?.scrollTop ?? 0,
        label: zh ? "返回审阅意见" : "Back to finding",
      };
      // Match metadata from work attempts so patches get manifest + diff mode!
      const attempt = work.attempts.find((a) => a.id === attemptId);
      const item = attempt?.items?.find((i) => i.ref === ref);
      const clickEpoch = inlineSwitchEpoch;
      void openWorkOriginalTab({
        workId: work.workId,
        attemptId,
        ref,
        name: item?.file?.name ?? name,
        mime: item?.file?.mime,
        byteSize: item?.file?.byteSize,
        contentHash: item?.contentHash ?? hash,
        manifest: item?.patch?.files,
        returnAnchor: ret,
        onLoaded: () => markMountedOriginalRead(work.workId, work.revision, ref, clickEpoch),
      });
    };
  }

  // Mount full authoritative Work detail directly inside Delivery workbench using the single shared
  // `work-actions.ts` action & draft-protection layer (`idScope: "inline"` -> ZERO duplicate DOM IDs, contract-check).
  const needsDecision = Boolean(work.userDecision);
  detailsWrap.hidden = false;
  detailsSummary.textContent = needsDecision
    ? `${zh ? "需要你决定" : "Needs your decision"} · ${workAction(work) ?? ""}`
    : zh
      ? "展开工作步骤、原件、验收与返工控制"
      : "Expand work steps, originals, acceptance & feedback controls";
  if (needsDecision || explicitOpen) detailsWrap.open = true;

  const errEl = document.getElementById("deliveryWorkError");
  const showInlineError = (msg: string) => {
    if (!errEl) return;
    errEl.textContent = msg;
    errEl.hidden = !msg;
    if (msg) errEl.scrollIntoView({ block: "nearest" });
  };

  const mountFreshInline = (targetWork: Work, restoreDraft = true, review = teamReview) => {
    const { mount } = workDetail(targetWork, "", "", review, { idScope: "inline" });
    mount(inlineHost);
    showInlineError("");
    mountedInlineWork = {
      work: targetWork,
      workId: targetWork.workId,
      revision: targetWork.revision,
      progressStamp: targetWork.progressStamp,
      roomId: targetWork.roomId,
      switchEpoch: inlineSwitchEpoch,
      lang: language(),
      teamReviewSig: JSON.stringify(review ?? null),
    };
    unlockInlineMount(targetWork.workId, targetWork.revision, inlineSwitchEpoch);
    const revForm = inlineHost.querySelector<HTMLFormElement>('[data-work-field="revise"]');
    inlineReadSources =
      revForm && targetWork.revisionSpec ? assignmentInputs(revForm, targetWork.roomId, targetWork.revisionSpec.sources) : undefined;
    const saved = getWorkDraft(targetWork.workId);
    if (saved) {
      if (saved.revision === targetWork.revision && saved.progressStamp === targetWork.progressStamp) {
        if (restoreDraft) restoreWorkDrafts(inlineHost, saved.draft);
      } else {
        // Unified read-only prior-revision/state draft recovery (`B3-CX-07b`, `ARCH-B3-01`): works identically whether
        // the work changed while mounted OR unmounted! NEVER auto-fills live inputs.
        renderPriorDraftBanner(
          inlineHost,
          { prevRevision: saved.revision, currentRevision: targetWork.revision, draft: saved.draft },
          () => {
            purgeWorkDrafts(targetWork.workId);
          },
        );
      }
    }
    void enhanceProse(inlineHost);
  };

  const prevMounted = mountedInlineWork;
  const sameWork = prevMounted?.workId === work.workId;
  const sameWorkVersion =
    sameWork &&
    prevMounted?.revision === work.revision &&
    prevMounted?.progressStamp === work.progressStamp;
  const sameLang = prevMounted?.lang === language();
  const sameTeamReview = prevMounted?.teamReviewSig === JSON.stringify(teamReview ?? null);

  if (sameWorkVersion && sameLang && sameTeamReview && inlineHost.childElementCount > 0 && prevMounted) {
    // Same version, team outcome & language refresh: DO NOT re-mount `#deliveryInlineWork`! Preserves textarea value, focus,
    // text selection, checkboxes, and open `<details>` 100% untouched (`contract-check`, `UX-B3-02`).
    prevMounted.work = work;
    prevMounted.switchEpoch = inlineSwitchEpoch;
    unlockInlineMount(work.workId, work.revision, inlineSwitchEpoch);
  } else if (sameWorkVersion && (!sameLang || !sameTeamReview) && inlineHost.childElementCount > 0 && prevMounted) {
    // UI language switched or team outcome updated while work revision & progressStamp are unchanged (`contract-check`):
    // NEVER falsely freeze as "Work changed"! Save editable draft and re-render cleanly.
    saveMountedInlineDraft();
    mountFreshInline(work, true, teamReview);
  } else if (
    sameWork &&
    !sameWorkVersion &&
    prevMounted &&
    inlineHost.childElementCount > 0 &&
    (hasNonEmptyWorkDraft(inlineHost) || Boolean(inlineHost.querySelector("[data-inline-stale-banner]")))
  ) {
    // Underlying work changed externally while user has unsent text: persist into the single unified
    // `workDraftsByWork` store so switching away and returning recovers it read-only (`B3-CX-07b`),
    // and freeze the mounted DOM in place until user loads latest.
    const alreadyFrozen = Boolean(inlineHost.querySelector("[data-inline-stale-banner]"));
    if (!alreadyFrozen) {
      saveWorkDraft(prevMounted.workId, {
        revision: prevMounted.revision,
        progressStamp: prevMounted.progressStamp,
        draft: captureWorkDrafts(inlineHost),
      });
    }
    const onLoadLatest = () => {
      const latest = cache.work;
      if (!latest || latest.workId !== prevMounted.workId) return;
      purgeWorkDrafts(prevMounted.workId);
      mountFreshInline(latest, false, cache.teamReview);
    };
    // ARCH-B3-02: If language toggled while frozen, re-render BOTH the frozen inline work DOM and stale banner in the new locale!
    if (alreadyFrozen && !sameLang) {
      const { mount } = workDetail(prevMounted.work, "", "", undefined, { idScope: "inline" });
      mount(inlineHost);
      const storedFrozen = getWorkDraft(prevMounted.workId);
      if (storedFrozen) restoreWorkDrafts(inlineHost, storedFrozen.draft);
      prevMounted.lang = language();
    }
    delete inlineHost.dataset.switching;
    delete inlineHost.dataset.switchingLabel;
    if (!inlineWorkBusy) inlineHost.inert = false;
    freezeStaleWorkDrafts(inlineHost, prevMounted.revision, onLoadLatest, { currentRevision: work.revision });
  } else {
    // Switching works (or clean mount): save outgoing work's unsent draft under the single shared store!
    if (prevMounted && !sameWork && inlineHost.childElementCount > 0) {
      saveMountedInlineDraft();
    }
    mountFreshInline(work, true, teamReview);
  }

  const runInlineJob = async (job: () => Promise<void>, preview = false) => {
    if (inlineWorkBusy) return;
    showInlineError("");
    if (!preview) {
      inlineWorkBusy = true;
      inlineHost.inert = true;
    }
    try {
      await job();
    } catch (err) {
      const { message, missingRef } = formatWorkActionError(inlineHost, err);
      showInlineError(message);
      if (!missingRef) errEl?.scrollIntoView({ block: "nearest" });
    } finally {
      if (!preview) {
        inlineWorkBusy = false;
        if (inlineHost.dataset.switching !== "true") inlineHost.inert = false;
      }
    }
  };

  const refreshAfterMutation = async (workId: string) => {
    // Mutation succeeded -> purge cached drafts for this work, bump switchEpoch, synchronize snapshot
    // first so its deliveryRevision is absorbed BEFORE the single post-mutation renderDeliveryView(true),
    // eliminating the 90ms delayed duplicate work_get echo & duplicate owner read receipts.
    purgeWorkDrafts(workId);
    inlineSwitchEpoch += 1;
    if (mountedInlineWork && mountedInlineWork.workId === workId) {
      mountedInlineWork = null;
    }
    suppressAutoDeliveryDuringMutation = true;
    try {
      await requestRefreshCb?.();
    } finally {
      suppressAutoDeliveryDuringMutation = false;
    }
    await renderDeliveryView(true);
  };

  // Strict immutable target validation (`P0 contract-check` & `UX-B3-02`): NEVER read mutable global `cache.work`!
  // Checks `inlineSwitchEpoch` (which only advances on switch/offline/mutation — NOT same-work background SSE refreshes!).
  const resolveBoundInlineWork = (): Work | null => {
    const target = mountedInlineWork;
    if (
      !target ||
      inlineHost.inert ||
      inlineHost.dataset.switching === "true" ||
      Boolean(inlineHost.querySelector("[data-inline-stale-banner]")) ||
      target.workId !== ui.selectedWorkId ||
      target.roomId !== room().id ||
      target.switchEpoch !== inlineSwitchEpoch ||
      inlineHost.dataset.mountedWorkId !== target.workId ||
      inlineHost.dataset.mountedEpoch !== String(inlineSwitchEpoch)
    ) {
      return null;
    }
    return target.work;
  };

  inlineHost.oninput = () => saveMountedInlineDraft();
  inlineHost.onchange = () => saveMountedInlineDraft();
  inlineHost.onclick = (event) => {
    const btn = (event.target as Element).closest<HTMLButtonElement>("[data-work]");
    if (!btn) return;
    const action = btn.dataset.work!;
    if (action === "reload-latest") return;
    if (action === "open") {
      event.preventDefault();
      const targetWorkId = btn.value || mountedInlineWork?.workId || ui.selectedWorkId;
      if (targetWorkId) void runInlineJob(() => refreshAfterMutation(targetWorkId));
      return;
    }
    const boundWork = resolveBoundInlineWork();
    if (!boundWork) {
      event.preventDefault();
      return;
    }
    if (action === "discuss") {
      event.preventDefault();
      $("messageInput").focus();
      return;
    }
    if (action === "results" || action === "confirm-and-share") {
      event.preventDefault();
      openResultsCb?.(boundWork.roomId, boundWork, action);
      return;
    }
    if (action === "access") {
      event.preventDefault();
      openAccessCb?.(boundWork.roomId);
      return;
    }
    if (action === "check-session") {
      event.preventDefault();
      openNativeSessionCb?.(btn.value);
      return;
    }
    const isPreview = action === "preview" || action === "changes";
    event.preventDefault();
    void runInlineJob(async () => {
      await executeWorkDetailAction({
        root: inlineHost,
        work: boundWork,
        trigger: btn,
        onRefreshWork: refreshAfterMutation,
        onInspectFile: async (w, root, trigger) => {
          if (trigger.dataset.work === "download") {
            await inspectFile(w, root, trigger);
            return;
          }
          // Open preview/changes in Right-Pane Multi-Tab Local Reader AND mark read-receipt indicator when loaded!
          const ref = trigger.value;
          const { attempt, item } = locateOriginal(w, ref, trigger);
          const scrollEl = document.querySelector<HTMLElement>(".workspace-scroll");
          const clickEpoch = inlineSwitchEpoch;
          await openWorkOriginalTab({
            workId: w.workId,
            attemptId: attempt?.id,
            stepId: item.reviewSource && "stepId" in item.reviewSource ? item.reviewSource.stepId : undefined,
            reviewedInputDigest:
              item.reviewSource && "reviewedInputDigest" in item.reviewSource
                ? item.reviewSource.reviewedInputDigest
                : undefined,
            ref: item.ref,
            name: item.file?.name ?? item.name,
            mime: item.file?.mime,
            byteSize: item.file?.byteSize,
            contentHash: item.contentHash,
            manifest: item.patch?.files,
            returnAnchor: { focusEl: trigger, scrollEl, scrollTop: scrollEl?.scrollTop ?? 0 },
            onLoaded: () => markMountedOriginalRead(w.workId, w.revision, ref, clickEpoch),
          });
        },
      });
    }, isPreview);
  };

  inlineHost.onsubmit = (event) => {
    const form = event.target as HTMLFormElement;
    const boundWork = resolveBoundInlineWork();
    if (!boundWork) {
      event.preventDefault();
      return;
    }
    event.preventDefault();
    const data = new FormData(form);
    void runInlineJob(async () => {
      await executeWorkDetailSubmit({
        work: boundWork,
        form,
        data,
        readSources: inlineReadSources,
        onRefreshWork: refreshAfterMutation,
        requestStatus: () => requestRefreshCb?.(),
        isStillActive: () => inlineHost.isConnected && mountedInlineWork?.workId === boundWork.workId,
      });
    });
  };
}

async function renderDiffPanel(
  diff: WorktreeDiffReport | undefined,
  selectedWorkId: string,
  selectedWtId: string,
  mode: "bound" | "independent" | "none",
  targetFile?: string,
  targetLine?: number,
  isStillCurrent: () => boolean = () => true,
  isEmptyDelivery = false,
) {
  const panel = $("deliveryDiffPanel");
  const grid = panel.parentElement;
  const zh = language() === "zh-CN";

  const targetWt = selectedWtId ? cache.worktrees.find((w) => w.id === selectedWtId) : undefined;
  const showActiveDiff = mode !== "none" && Boolean(targetWt);
  const selectorList = showActiveDiff && targetWt ? (mode === "bound" ? worktreesBoundToWork(selectedWorkId) : [targetWt]) : [];

  // Preserve mounted virtualized diff & user scroll position when unrelated room messages trigger a refresh
  // and the displayed worktree diff fingerprint + selector options have NOT changed!
  const nextDiffSig =
    showActiveDiff && targetWt && diff && !targetFile && targetLine === undefined
      ? [
          language(),
          mode,
          selectedWorkId,
          targetWt.id,
          diff.diffSha256,
          diff.headCommit,
          diff.dirty ? "1" : "0",
          diff.aheadOfBase ? "1" : "0",
          diff.workdirBusy ? "1" : "0",
          diff.untrackedTotal,
          selectorList.map((w) => `${w.id}:${worktreeDisplayState(w, zh).kind}`).join(","),
        ].join("|")
      : "";
  if (
    nextDiffSig &&
    nextDiffSig === lastRenderedDiffSig &&
    diffHandle &&
    panel.dataset.worktreeId === targetWt?.id &&
    panel.querySelector("#dlvDiffStage .delta-file")
  ) {
    panel.hidden = false;
    return;
  }

  diffHandle?.dispose();
  diffHandle = undefined;
  lastRenderedDiffSig = "";

  // contract-check & contract-check: When no worktree is associated with this work/room, collapse the diff panel
  // cleanly, give deliverables full width, and NEVER display another work's branch, diff, or remove control!
  grid?.classList.toggle("no-worktrees", !showActiveDiff);
  panel.classList.toggle("is-empty-wt", !showActiveDiff);
  panel.dataset.worktreeId = showActiveDiff && targetWt ? targetWt.id : "";
  panel.dataset.worktreeMode = mode;

  if (!showActiveDiff || !targetWt) {
    // ux-check: In empty delivery state (0 works, 0 selected worktrees), `#deliveryEmptyState` is the
    // single focused card — hide `#deliveryDiffPanel` instead of stacking a third empty card below!
    if (isEmptyDelivery) {
      panel.hidden = true;
      clearHtmlCache(panel);
      panel.replaceChildren();
      return;
    }
    panel.hidden = false;
    const emptySummary = !cache.worktrees.length
      ? zh
        ? "实时工作树 Diff · 暂无活跃工作树"
        : "Live Worktree Diff · No active worktrees"
      : selectedWorkId
        ? zh
          ? "实时工作树 Diff · 当前工作未绑定工作树"
          : "Live Worktree Diff · No worktree bound to this work"
        : zh
          ? "实时工作树 Diff · 当前房间暂无绑定工作树"
          : "Live Worktree Diff · No worktree bound in this room";
    const emptyDesc = !cache.worktrees.length
      ? zh
        ? "通过工作树隔离并行开发时，实时变更将在此呈现（支持 2,000+ 行 Shiki 虚拟滚动高亮）。"
        : "When isolated Git worktrees are registered, live diffs appear here with chunked virtualized Shiki syntax highlighting."
      : zh
        ? "此工作未绑定 Git Worktree；为防混淆审阅材料，不展示其他工作的分支、Diff 或回收入口。"
        : "No Git worktree is bound to this delivery. Other works' branches, diffs, and removal actions are intentionally withheld here.";
    clearHtmlCache(panel);
    panel.innerHTML = `<details class="dlv-empty-wt-collapse"><summary>${h(emptySummary)}</summary><p class="inspector-caption">${h(emptyDesc)}</p></details>`;
    return;
  }

  // Scope the selector strictly to worktrees bound to the selected work (or only this single independent worktree).
  panel.hidden = false;
  const options = selectorList
    .map((w) => {
      const st = worktreeDisplayState(w, zh);
      const bTitle = w.boundWorkId ? ui.snapshot?.workTitles?.[w.boundWorkId] ?? "" : "";
      const cleanName = humanizeWorktreeLabel(w.branch, { workTitle: bTitle, zh });
      return `<option value="${h(w.id)}"${w.id === targetWt.id ? " selected" : ""}>${h(cleanName)} (${h(st.label)})</option>`;
    })
    .join("");

  const independentNotice =
    mode === "independent"
      ? `<div class="decision-warning dlv-independent-banner" data-worktree-independent="true" role="status"><strong>${zh ? "独立查看工作树（非当前选中交付）" : "Independent worktree inspection"}</strong><p>${h(
          targetWt.boundWorkId
            ? zh
              ? `此工作树归属另一项工作（${ui.snapshot?.workTitles?.[targetWt.boundWorkId] ?? targetWt.boundWorkId}），并非当前选中工作的审阅材料。`
              : `This worktree belongs to another work (${ui.snapshot?.workTitles?.[targetWt.boundWorkId] ?? targetWt.boundWorkId}), not the currently selected delivery.`
            : zh
              ? "此工作树尚未绑定任何工作，仅供所有者独立查看。"
              : "This worktree is not bound to any work; shown for independent owner inspection only.",
        )}</p></div>`
      : "";

  const statusChips = diff
    ? [
        diff.dirty
          ? `<span class="dlv-chip warn">${zh ? "工作区有未提交改动" : "Modified"}</span>`
          : `<span class="dlv-chip ok">${zh ? "干净" : "Clean"}</span>`,
        diff.aheadOfBase ? `<span class="dlv-chip info">${zh ? "领先基线" : "Ahead of base"}</span>` : "",
        diff.workdirBusy ? `<span class="dlv-chip warn">${zh ? "目录租约占用中" : "Workdir busy"}</span>` : "",
        diff.untrackedTotal > 0
          ? `<span class="dlv-chip">${zh ? `新增文件 ${diff.untrackedTotal}` : `${diff.untrackedTotal} new file${diff.untrackedTotal === 1 ? "" : "s"}`}${diff.untrackedTruncated ? "+" : ""}</span>`
          : "",
        diff.truncated ? `<span class="dlv-chip warn">${zh ? "Diff 已安全截断至 2 MiB" : "Truncated at 2 MiB"}</span>` : "",
      ]
        .filter(Boolean)
        .join("")
    : "";
  const wtTechDetails = diff
    ? `<details class="tech-details"><summary>${tr("Technical details")}</summary><dl>
        <div><dt>${zh ? "工作树分支" : "Worktree branch"}</dt><dd>${h(targetWt.branch)}</dd></div>
        <div><dt>${zh ? "基线提交" : "Base commit"}</dt><dd>${h(diff.baseCommit)}</dd></div>
        <div><dt>${zh ? "当前提交" : "Head commit"}</dt><dd>${h(diff.headCommit)}</dd></div>
        <div><dt>${zh ? "Diff 摘要" : "Diff SHA-256"}</dt><dd>${h(diff.diffSha256)}</dd></div>
      </dl></details>`
    : "";

  clearHtmlCache(panel);
  panel.innerHTML = `<div class="dlv-panel-head">
      <h3>${zh ? "代码变更" : "Code changes"}</h3>
      <div class="dlv-wt-controls">
        <select id="dlvWorktreeSelect" aria-label="${zh ? "选择工作树" : "Select worktree"}">${options}</select>
        <button type="button" class="text-button" id="dlvOpenWtReader" data-target-wt="${h(targetWt.id)}" data-target-branch="${h(targetWt.branch)}">${zh ? "在右侧阅读 ↗" : "Open in Reader ↗"}</button>
        <button type="button" class="text-button dlv-remove-wt" id="dlvRemoveWtBtn" data-target-wt="${h(targetWt.id)}" data-target-branch="${h(targetWt.branch)}">${zh ? "回收…" : "Remove…"}</button>
      </div>
    </div>
    ${independentNotice}
    <div class="dlv-chip-row">${statusChips}</div>
    <div id="dlvDiffStage" class="dlv-diff-stage"></div>
    ${wtTechDetails}`;

  // Bind exact immutable snapshot of targetWt to every button so concurrent switches can NEVER hit the wrong worktree!
  const pinnedWt = { id: targetWt.id, branch: targetWt.branch, boundWorkId: targetWt.boundWorkId };
  const select = panel.querySelector<HTMLSelectElement>("#dlvWorktreeSelect")!;
  select.onchange = () => {
    void renderDeliveryView(true, undefined, undefined, { kind: "worktree", worktreeId: select.value });
  };
  const openInReader = panel.querySelector<HTMLButtonElement>("#dlvOpenWtReader")!;
  openInReader.onclick = () => {
    const bTitle = pinnedWt.boundWorkId ? ui.snapshot?.workTitles?.[pinnedWt.boundWorkId] ?? "" : "";
    const cleanBranch = humanizeWorktreeLabel(pinnedWt.branch, { workTitle: bTitle, zh });
    void openWorktreeDiffTab(pinnedWt.id, cleanBranch, targetFile, targetLine, {
      focusEl: openInReader,
      scrollEl: document.querySelector<HTMLElement>(".workspace-scroll"),
      scrollTop: document.querySelector<HTMLElement>(".workspace-scroll")?.scrollTop ?? 0,
      label: zh ? "返回工作台" : "Back to workbench",
    });
  };
  const removeBtn = panel.querySelector<HTMLButtonElement>("#dlvRemoveWtBtn")!;
  removeBtn.onclick = () => {
    const msg = zh
      ? `确认回收工作树「${pinnedWt.branch}」？\n\n仅当工作区干净且绑定的工作已验收生效（未暂停/未过期）时才会移除；若存在未验收改动或撤权暂停将被保护拒绝。`
      : `Remove worktree "${pinnedWt.branch}"?\n\nRemoval is permitted ONLY when the worktree is clean and any bound work has active effective acceptance. Dirty, unaccepted, or suspended worktrees are protected.`;
    void confirmAction({
      title: zh ? "回收工作树" : "Remove worktree",
      message: msg,
      danger: true,
      trigger: removeBtn,
    }).then((ok) => {
      if (!ok) return;
      void api
        .removeWorktree(pinnedWt.id, true)
        .then(() => {
          toast(zh ? `已回收工作树 ${pinnedWt.branch}` : `Removed worktree ${pinnedWt.branch}`);
          liveGitChecks.delete(pinnedWt.id);
          revalidateReaderTabs({ removedWorktreeId: pinnedWt.id });
          if (ui.selectedWorktreeId === pinnedWt.id) ui.selectedWorktreeId = "";
          requestRefreshCb?.();
          renderWorkbenchSidebar(true);
          void renderDeliveryView(true);
        })
        .catch((err) => toast(localizeErrorMessage(err), "error"));
    });
  };

  const stage = panel.querySelector<HTMLElement>("#dlvDiffStage")!;
  if (!diff) {
    stage.innerHTML = `<p class="inspector-caption">${zh ? "无法加载工作树 Diff。" : "Unable to load worktree diff."}</p>`;
    return;
  }
  if (!diff.diff.trim()) {
    const untracked = diff.untracked.length
      ? `<details open><summary>${zh ? `未跟踪文件 (${diff.untrackedTotal})` : `Untracked files (${diff.untrackedTotal})`}</summary><ul class="dlv-untracked-list">${diff.untracked
          .slice(0, 50)
          .map((f) => `<li><code>${h(f)}</code></li>`)
          .join("")}</ul></details>`
      : "";
    stage.innerHTML = `<p class="inspector-caption">${zh ? "相对基线提交暂无已跟踪文件 Diff。" : "No tracked diff changes against base commit."}</p>${untracked}`;
    return;
  }
  const { renderDiff } = await import("./viewer/diff.js");
  if (!isStillCurrent()) return;
  const handle = await renderDiff(
    stage,
    diff.diff,
    { index: 0, targetFile, targetLine },
    {
      virtualViewportHeight: 440,
      onViewSource: () => {
        openDocumentTab({
          key: `wt-raw:${pinnedWt.id}`,
          title: `${pinnedWt.branch}.diff`,
          kind: "text",
          text: diff.diff,
          worktreeId: pinnedWt.id,
          ...(pinnedWt.boundWorkId ? { workId: pinnedWt.boundWorkId } : {}),
        });
      },
    },
  );
  if (!isStillCurrent()) {
    handle?.dispose();
    return;
  }
  diffHandle = handle;
  lastRenderedDiffSig = nextDiffSig;
}

function summarizeDispatchRef(
  r: HandoffBriefResponse["recentRoomContext"][number],
  zh: boolean,
): { summary: string; safetyNote?: string; isDispatch: boolean } {
  if (r.dispatch?.module !== "work") return { summary: r.excerpt, isDispatch: false };
  const ref = r.dispatch.ref;
  const action = ref.startsWith("receipt_missing_")
    ? tr("Assignment ended without a result")
    : ref.startsWith("receipt_answer_")
      ? zh
        ? "已回复澄清"
        : "Clarification answered"
      : ref.startsWith("receipt_")
        ? tr("Work returned for review")
        : tr("Work assigned");
  const title = r.dispatch.workId ? ui.snapshot?.workTitles?.[r.dispatch.workId] ?? "" : "";
  const hasSafety = /do not take external actions/i.test(r.excerpt);
  return {
    summary: title ? `${action} · ${title}` : action,
    ...(hasSafety
      ? {
          safetyNote: zh
            ? "安全提示：外部操作需另行经所有者审核批准。"
            : "Safety boundary: do not take external actions without separate owner review.",
        }
      : {}),
    isDispatch: true,
  };
}

function renderHandoffBriefPanel(brief?: HandoffBriefResponse, work?: Work) {
  const host = $("deliveryHandoffPanel");
  const zh = language() === "zh-CN";
  if (!brief) {
    host.hidden = true;
    setHtml(host, "");
    return;
  }
  const { userConstraints, relatedRoomReferences: related, recentRoomContext: recent, deliveries, requiredOriginals } = brief;
  if (!userConstraints.length && !deliveries.length && !requiredOriginals.length && !related.length && !recent.length) {
    host.hidden = true;
    setHtml(host, "");
    return;
  }
  host.hidden = false;
  const stepRoleLookup = new Map<string, WorkbenchStepRole>();
  for (const s of work?.steps ?? []) {
    stepRoleLookup.set(s.id, s.requireInputReview || /(review|audit|verify)/i.test(s.id) ? "review" : "impl");
  }
  const roleBadgeLabel = (role: WorkbenchStepRole) =>
    role === "impl" ? (zh ? "实现" : "Impl") : role === "review" ? (zh ? "复核" : "Review") : zh ? "步骤" : "Step";
  const deliveryStatusLabel = (status: string) => {
    const map: Record<string, [string, string]> = {
      valid: ["Current", "当前有效"],
      superseded: ["Superseded", "已替代"],
      revoked_or_unavailable: ["Revoked or unavailable", "已撤权或不可用"],
    };
    return map[status]?.[zh ? 1 : 0] ?? progressLabel(status);
  };
  const bindingLabel = (src: string) => {
    const map: Record<string, [string, string]> = {
      step_source: ["Step input", "步骤输入"],
      work_input: ["Work input", "工作输入"],
      room_rule: ["Room rule", "房间约定"],
      room_message: ["Room message", "房间消息"],
      room_request: ["Room request", "房间需求"],
      attempt_input: ["Attempt input", "尝试输入"],
      clarification_answer: ["Clarification answer", "澄清答复"],
    };
    return map[src]?.[zh ? 1 : 0] ?? src.replaceAll("_", " ");
  };
  const boundHtml = userConstraints.length
    ? `<div class="dlv-brief-group"><h4>${zh ? "权威绑定约束" : "Authoritative bound constraints"} (${userConstraints.length})</h4>${userConstraints
        .map(
          (c) =>
            `<div class="dlv-brief-row authoritative"><div class="dlv-brief-row-head"><b>${h(senderName(c.senderId))}</b><small>${h(bindingLabel(c.bindingSource))} · v${c.revision}</small></div><p>${h(c.excerpt)}</p></div>`,
        )
        .join("")}</div>`
    : "";
  const stepTitleById = new Map<string, string>();
  for (const s of work?.steps ?? []) stepTitleById.set(s.id, s.title || s.id);
  const deliveriesHtml = deliveries.length
    ? `<div class="dlv-brief-group"><h4>${zh ? "交付状态与验收" : "Deliveries & acceptance"} (${deliveries.length})</h4>${deliveries
        .map((d) =>
          d.folded
            ? `<div class="dlv-brief-row non-auth"><div class="dlv-brief-row-head"><b>${h(stepTitleById.get(d.stepId) ?? (zh ? "已折叠步骤" : "Folded step"))}</b><small>${zh ? "已撤权或不可用（已折叠）" : "Revoked / unavailable (folded)"}</small></div></div>`
            : `<div class="dlv-brief-row authoritative" data-brief-hash="${h(d.contentHash)}"><div class="dlv-brief-row-head"><b title="${h(d.name)}">${h(humanizeDeliverableName(d.name, zh))}</b><small>${h(deliveryStatusLabel(d.status))} · ${d.accepted ? (zh ? "有效验收" : "Accepted") : d.acceptanceStatus === "suspended" ? (zh ? "验收暂停" : "Acceptance suspended") : zh ? "未签收" : "Unaccepted"}</small></div></div>`,
        )
        .join("")}</div>`
    : "";
  // contract-check supplement: De-noise non-authoritative room context (collapse by default; summarize work dispatches
  // concisely using typed dispatch metadata and fold raw protocol strings into <details>).
  const nonAuthRefs = [...related, ...recent];
  const roomRefHtml = nonAuthRefs.length
    ? `<details class="dlv-brief-group"><summary>${zh ? "相关与近期房间记录（仅供参考）" : "Related & recent room context (reference only)"} · ${nonAuthRefs.length}</summary>${nonAuthRefs
        .map((r) => {
          const relLabel =
            r.relation === "matched_room_reference"
              ? zh
                ? "相关匹配"
                : "Matched reference"
              : zh
                ? "近期参考"
                : "Recent context";
          const formatted = summarizeDispatchRef(r, zh);
          const bodyHtml = formatted.isDispatch
            ? `<p>${h(formatted.summary)}</p>${formatted.safetyNote ? `<small class="muted">${h(formatted.safetyNote)}</small>` : ""}<details class="tech-details"><summary>${zh ? "原始派发记录" : "Raw dispatch record"}</summary><p>${h(r.excerpt)}</p></details>`
            : `<p>${h(formatted.summary)}</p>`;
          return `<div class="dlv-brief-row non-auth"><div class="dlv-brief-row-head"><b>${h(senderName(r.senderId))}</b><small>${h(relLabel)} · v${r.revision}</small></div>${bodyHtml}</div>`;
        })
        .join("")}</details>`
    : "";
  // ux-check: Deduplicate requiredOriginals strictly by immutable `(workId, ref, hash, permissionBoundary)`
  // and render combined `Impl` / `Review` role badges on a single chip with readable filenames.
  const groupedOriginals = groupHandoffOriginals(requiredOriginals, stepRoleLookup);
  const originalsHtml = groupedOriginals.length
    ? `<div class="dlv-brief-group"><h4>${zh ? "必读原件清单" : "Required originals"} (${groupedOriginals.length})</h4><div class="dlv-output-list">${groupedOriginals
        .map((g, idx) => {
          const o = g.primary;
          const displayName = humanizeDeliverableName(o.name, zh);
          const roleChips = g.roles
            .map((r) => `<span class="dlv-role-badge" data-role="${h(r)}">${h(roleBadgeLabel(r))}</span>`)
            .join("");
          return `<button type="button" class="dlv-output-chip" data-brief-orig="${idx}" data-orig-roles="${h(g.roles.join(","))}" title="${h(`${o.name} · SHA-256 ${o.hash}`)}"><span>${h(displayName)}</span> <small>${formatBytes(o.byteSize)}</small>${roleChips ? `<span class="dlv-role-badges">${roleChips}</span>` : ""}</button>`;
        })
        .join("")}</div></div>`
    : "";
  const briefTechDetails = `<details class="tech-details"><summary>${tr("Technical details")}</summary><dl>
    <div><dt>${zh ? "权限版本" : "Access version"}</dt><dd>${brief.anchor.policyEpoch}</dd></div>
    ${brief.anchor.scope.workId ? `<div><dt>${zh ? "工作标识" : "Work reference"}</dt><dd>${h(brief.anchor.scope.workId)}</dd></div>` : ""}
    ${deliveries.filter((d) => !d.folded).map((d) => `<div><dt>${h(humanizeDeliverableName(d.name, zh))}</dt><dd>${h(d.contentHash.slice(0, 12))}</dd></div>`).join("")}
  </dl></details>`;

  setHtml(
    host,
    `<div class="dlv-panel-head"><h3>${zh ? "跨宿主接续简报" : "Handoff brief"}</h3><small class="muted">${zh ? "只读摘要" : "Read-only summary"}</small></div>${boundHtml}${deliveriesHtml}${originalsHtml}${roomRefHtml}${briefTechDetails}`,
  );
  for (const btn of host.querySelectorAll<HTMLButtonElement>("[data-brief-orig]")) {
    btn.onclick = () => {
      const group = groupedOriginals[Number(btn.dataset.briefOrig)];
      const entry = group?.primary;
      if (!entry) return;
      const args = entry.openArgs as { workId?: string; attemptId?: string; stepId?: string; reviewedInputDigest?: string; ref?: string };
      if (!args.workId || !args.ref) return;
      const targetRev = cache.work?.workId === args.workId ? cache.work.revision : mountedInlineWork?.workId === args.workId ? mountedInlineWork.revision : undefined;
      const clickEpoch = inlineSwitchEpoch;
      void openWorkOriginalTab({
        workId: args.workId,
        attemptId: args.attemptId,
        stepId: args.stepId,
        reviewedInputDigest: args.reviewedInputDigest,
        ref: args.ref,
        name: entry.name,
        byteSize: entry.byteSize,
        contentHash: entry.hash,
        ...(targetRev !== undefined
          ? { onLoaded: () => markMountedOriginalRead(args.workId!, targetRev, args.ref!, clickEpoch) }
          : {}),
      });
    };
  }
}

/** Single authoritative inline read-receipt sync (`ux-check` + `ui-check`): guards workId, exact revision,
 * and switchEpoch so stale cross-revision `onLoaded` callbacks never clear newer revisions' unread state,
 * clears matching unread indicators, updates `pendingOriginals`, and dispatches a bubbling `keelbay:original-read`. */
function markMountedOriginalRead(workId: string, revision: number, ref: string, expectedEpoch?: number) {
  const inlineHost = document.getElementById("deliveryInlineWork");
  if (
    !inlineHost ||
    !inlineHost.isConnected ||
    !mountedInlineWork ||
    mountedInlineWork.workId !== workId ||
    mountedInlineWork.revision !== revision ||
    (expectedEpoch !== undefined && mountedInlineWork.switchEpoch !== expectedEpoch)
  ) {
    return;
  }
  const sel = `[data-unread-file="${CSS.escape(ref)}"]`;
  for (const lbl of inlineHost.querySelectorAll<HTMLElement>(sel)) {
    delete lbl.dataset.unreadFile;
    lbl.textContent = tr("Original returned in full");
  }
  if (!inlineHost.querySelector(sel)) {
    mountedInlineWork.work.pendingOriginals = mountedInlineWork.work.pendingOriginals?.filter((id) => id !== ref);
    if (cache.work?.workId === workId && cache.work.revision === revision) {
      cache.work.pendingOriginals = cache.work.pendingOriginals?.filter((id) => id !== ref);
    }
  }
  inlineHost.dispatchEvent(
    new CustomEvent("keelbay:original-read", {
      bubbles: true,
      detail: { ref, workId, revision },
    }),
  );
}
