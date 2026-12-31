import { syncRoomAccess } from "./work-room-access.js";
import { syncRoomWork } from "./work-overview.js";
import { watchResults } from "./result-watch.js";
import { syncNativeTurn } from "./native-turn.js";
import { language, onLanguageChange, tr } from "./locale.js";
import {openProgress, syncProgress} from "./work-progress.js";
import { openDecision, syncDecision } from "./acceptance.js";
import type { BusEvent } from "@keelbay/core";
import { ApiError, api, onAuthRevoked, openEventStream, setOfflineWriteGuard } from "./api.js";
import {
  applyProgressDelta,
  applyProgressDone,
  applyProgressSnapshot,
  clearAllTurnProgress,
} from "./turn-progress.js";
import { clearAllComposerDrafts } from "./drafts.js";
import { clearRouteOnRevocation, consumeInitialRoute, syncUrlFromState, withSuppressedRoutePush, type AppRoute } from "./router.js";
import { $, PACKET_MS, ui, session, SPEECH_MS, SPEECH_YIELD_MS, speechEnd, defaultRoomView } from "./state.js";
import { buildModel } from "./model.js";
import { clearHtmlCache, dismissToast, toast } from "./format.js";
import { localizeErrorMessage } from "./error-messages.js";
import { render, renderConnection } from "./render.js";
import { wakeCanvas } from "./canvas.js";
import { leaveContextIfOpen } from "./actions.js";
import { clearDeliveryWorkbenchOnOffline } from "./workbench-delivery.js";
import { clearRightWorkbenchOnOffline, revalidateReaderTabs } from "./workbench-reader.js";
import { clearAllWorkDrafts } from "./work-actions.js";
import { clearCreateWorkDrafts } from "./work-create.js";

let refreshTimer = 0;
let retryTimer = 0;
let budgetTimer = 0;
let authRevokeEpoch = 0;
let streamGeneration = 0;
let streamReconnectTimer = 0;
let activeStreamProbe: AbortController | null = null;

function cancelStreamActivity() {
  streamGeneration += 1;
  clearTimeout(streamReconnectTimer);
  streamReconnectTimer = 0;
  if (activeStreamProbe) {
    activeStreamProbe.abort();
    activeStreamProbe = null;
  }
  ui.closeStream?.();
  ui.closeStream = null;
  ui.streamOpen = false;
}
export function currentAuthRevokeEpoch(): number {
  return authRevokeEpoch;
}

export function offlineActionNotice(): string {
  return language() === "zh-CN"
    ? "离线重连中，暂未发送，草稿已保留"
    : "Reconnecting to local service — not sent yet; your draft is kept";
}
setOfflineWriteGuard(() => ui.connected, offlineActionNotice);

export async function act(task: () => Promise<unknown>, success?: string): Promise<boolean> {
  if (!ui.connected) {
    toast(offlineActionNotice());
    return false;
  }
  const epoch = authRevokeEpoch;
  try {
    await task();
    if (epoch !== authRevokeEpoch || !ui.connected) return false;
    if (success) toast(success);
    await refresh();
    return epoch === authRevokeEpoch && ui.connected;
  } catch (error) {
    if (epoch !== authRevokeEpoch || !ui.connected) return false;
    toast(localizeErrorMessage(error), "error");
    return false;
  }
}
let initialRouteApplier: ((route: AppRoute) => void) | undefined;

export function setInitialRouteApplier(fn: (route: AppRoute) => void) {
  initialRouteApplier = fn;
}

const OWNER_REVOKE_KEY = "keelbay.ownerAuthRevoked";
const authChannel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("keelbay-owner-auth") : null;
if (authChannel) {
  authChannel.onmessage = (ev) => {
    if (ev.data?.type === "owner_revoked") revokeOwnerSession(false, ev.data?.purgeDrafts !== false);
  };
}
window.addEventListener("storage", (ev) => {
  if (ev.key === OWNER_REVOKE_KEY && ev.newValue) revokeOwnerSession(false, true);
});
onAuthRevoked((explicitRevoke) => revokeOwnerSession(explicitRevoke, explicitRevoke));

/** Immediately lock this tab, close SSE with 0 reconnect storms, wipe all DOM PII, and optionally notify peer tabs (`disconnect-check`).
 * Explicit owner disconnect/revocation (`explicitRevoke = true`) ALSO purges persisted unsent drafts across tabs (`harden-check`),
 * while daemon crash/restart (`explicitRevoke = false`) wipes lock-screen DOM PII yet keeps tab-scoped plain-text drafts
 * ready for same-workspace re-pair (`QA-R2-REAL-006`). */
export function revokeOwnerSession(broadcast = true, explicitRevoke = true) {
  // Always advance monotonic authRevokeEpoch so any in-flight pre-revoke bootstrap/snapshot
  // promise discards its stale response instead of resurrecting authenticated UI (`harden-check`).
  authRevokeEpoch += 1;
  if (explicitRevoke) {
    clearAllComposerDrafts({ purgeStorage: true });
    clearCreateWorkDrafts({ purgeStorage: true });
  }
  const alreadyLocked = !ui.connected && ui.model === null && offlineReason === "owner_required" && !$("offline").hidden;
  if (alreadyLocked) return;
  setOffline("owner_required", { purgeStoredDrafts: explicitRevoke });
  if (broadcast) {
    try {
      authChannel?.postMessage({ type: "owner_revoked", purgeDrafts: explicitRevoke, at: Date.now() });
    } catch {
      // ignore closed channel
    }
    if (explicitRevoke) {
      try {
        localStorage.setItem(OWNER_REVOKE_KEY, String(Date.now()));
      } catch {
        // ignore storage restrictions
      }
    }
  }
}

/** The native transcript is shown only in a session's sync view; fetch it only while that view is open. */
const nativeViewOpen = () => ui.selection.kind === "session" && ui.view === "chat" && ui.chatSource === "native";

// Do not let a continuous event stream postpone every render. Coalesce
// bursts from the first event and serialize requests so stale snapshots
// cannot overwrite a later response or a revoked owner session.
const pendingMessages = new Map<string, number>();
let pendingEarlier: string | undefined;
let activeRefresh: Promise<void> | undefined;
let queuedRefresh: Promise<void> | undefined;

export function refresh(): Promise<void> {
  clearTimeout(refreshTimer);
  refreshTimer = 0;
  if (activeRefresh) {
    return (queuedRefresh ??= activeRefresh.then(() => {
      queuedRefresh = undefined;
      return refresh();
    }));
  }
  activeRefresh = fetchAndRender().finally(() => {
    activeRefresh = undefined;
  });
  return activeRefresh;
}

async function fetchAndRender() {
  const epoch = authRevokeEpoch;
  try {
    const earlier = pendingEarlier;
    pendingEarlier = undefined;
    const prior = ui.snapshot;
    if (!ui.connected) {
      const st = await api.ownerStatus();
      if (epoch !== authRevokeEpoch) return;
      if (!st.connected) {
        setOffline("owner_required", { purgeStoredDrafts: Boolean(st.revoked) });
        return;
      }
    }
    if (epoch !== authRevokeEpoch) return;
    const selected = ui.inspector;
    const decision = openDecision();
    const following = openProgress();
    const results = watchResults();
    const nativeId = nativeViewOpen() ? ui.selection.id : undefined;
    const [snapshot, transcript] = await Promise.all([
      api.snapshot(prior, earlier, {
        open: decision, watchResults: results?.watch, followWork: following?.dataset.followWork,
        inspectMessage: selected?.kind === "message" ? selected.id : undefined,
      }),
      nativeId ? api.native(nativeId) : undefined,
    ]);
    if (epoch !== authRevokeEpoch || prior !== ui.snapshot) return;
    const initial = !ui.model;
    const restarted = !!prior && prior.cursor?.instance !== snapshot.cursor?.instance;
    if (selected !== ui.inspector) delete snapshot.inspection;
    if (restarted) {
      ui.inspector = null;
      $("inspector").classList.remove("open");
      clearRightWorkbenchOnOffline();
      clearDeliveryWorkbenchOnOffline();
      clearAllWorkDrafts();
      pendingMessages.clear();
      ui.native.clear();
      ui.seenSeq = 0;
      ui.speaking.clear();
      ui.packets.length = 0;
      ui.receiving.clear();
      ui.read.clear();
      ui.freshMessages.clear();
      ui.flashedSeq = 0;
    }

    syncDecision(decision, snapshot.decisions);
    results?.sync(snapshot.resultStamps);
    ui.snapshot = snapshot;
    ui.model = buildModel(snapshot);
    syncNativeTurn();
    // Re-read a selection lost to a full reload or selected while
    // the preceding request was in flight. Don't loop on a missing ID.
    if (ui.inspector?.kind === "message" && (!prior || selected !== ui.inspector) &&
        !ui.model.messages.some(m => m.id === ui.inspector?.id)) scheduleRefresh();
    // An idle room may age out of the window without emitting any events.
    clearTimeout(budgetTimer);
    const expiry = Math.min(...snapshot.conversations.map(c =>
      c.kind === "room" && c.budgetUsage?.nextExpiry ? Date.parse(c.budgetUsage.nextExpiry) : Infinity));
    if (Number.isFinite(expiry)) budgetTimer = window.setTimeout(scheduleRefresh, Math.max(500, expiry - Date.now()));
    ui.followContext?.();
    syncRoomWork();
    syncRoomAccess(snapshot.roomAuto);
    syncProgress(following,snapshot.workProgress);
    for (const [id, record] of ui.native) {
      const current = session(id);
      if (!current || current.bindingEpoch !== record.bindingEpoch || current.checkpoint?.version !== record.checkpoint?.version)
        ui.native.delete(id);
    }
    if (nativeId && transcript && !restarted && session(nativeId)?.bindingEpoch === transcript.bindingEpoch &&
        session(nativeId)?.checkpoint?.version === transcript.checkpoint?.version)
      ui.native.set(nativeId, transcript);
    if (!ui.connected || restarted) {
      clearTimeout(retryTimer);
      retryTimer = 0;
      offlineReason = undefined;
      hideReconnectBanner();
      ui.connected = true;
      ui.seenSeq = Math.max(ui.seenSeq, snapshot.lastEventSeq);
      connectStream();
    }
    for (const [id, seq] of pendingMessages) {
      if (seq > snapshot.lastEventSeq) continue;
      pendingMessages.delete(id);
      ui.freshMessages.add(id);
    }
    for (const id of ui.freshMessages) {
      const message = ui.model.messages.find((m) => m.id === id);
      if (!message?.text) continue;
      const now = performance.now();
      // one voice at a time: facing bubbles share the gap between stations, so the new one waits for the old to leave
      let startAt = now;
      for (const [speaker, speech] of ui.speaking)
        if (speaker !== message.sender && speech.roomId === message.conversationId && speechEnd(speech) > now) {
          speech.leaveAt = Math.min(speech.leaveAt ?? Infinity, now + SPEECH_YIELD_MS);
          startAt = Math.max(startAt, speech.leaveAt);
        }
      ui.speaking.set(message.sender, {
        text: message.text,
        startAt,
        until: startAt + SPEECH_MS,
        roomId: message.conversationId,
      });
    }
    if (!ui.model.rooms.some((r) => r.id === ui.roomId)) {
      const preferred = ui.model.rooms.find((r) => r.members.some((id) => !session(id)?.demo)) ?? ui.model.rooms[0];
      if (preferred) ui.roomId = preferred.id;
      else ui.roomId = "";
    }
    let appliedInitialUrlRoute = false;
    if (initial) {
      const initialRoute = consumeInitialRoute();
      if (initialRoute && initialRouteApplier) {
        appliedInitialUrlRoute = true;
        withSuppressedRoutePush(() => initialRouteApplier!(initialRoute));
      } else {
        // Studio opens directly on its room (defaulting to Delivery when active Work exists).
        // An empty or personal workspace starts with the user's decisions and remaining work.
        if (!ui.model.rooms.length || ui.model.sessions.some((s) => !s.demo)) {
          ui.selection = { kind: "workspace", id: "" };
        } else if (ui.roomId) {
          ui.selection = { kind: "room", id: ui.roomId };
          ui.view = defaultRoomView(ui.roomId);
        }
      }
    }
    if (!appliedInitialUrlRoute && ui.selection.kind !== "workspace" && ui.selection.kind !== "context" && !ui.model.rooms.length) {
      const live = ui.model.sessions.find((s) => !s.demo) ?? ui.model.sessions[0];
      if (live && (ui.selection.kind !== "session" || !session(ui.selection.id))) {
        ui.selection = { kind: "session", id: live.id };
        ui.view = "chat";
      }
    } else if (ui.selection.kind === "session" && !session(ui.selection.id)) {
      ui.selection = { kind: "room", id: ui.roomId };
      ui.view = defaultRoomView(ui.roomId);
      syncUrlFromState("replace");
    } else if (ui.selection.kind === "room" && ui.selection.id !== ui.roomId) {
      ui.selection = { kind: "room", id: ui.roomId };
      ui.view = defaultRoomView(ui.roomId);
      syncUrlFromState("replace");
    }
    // Revalidate all open Reader tabs and unmounted work drafts unconditionally on EVERY snapshot
    // (regardless of whether Center is on Chat, Delivery, or Workspace Home — `ui-check` & `UX-B3-03`).
    const hadWorktreeEvent = snapshot.events.some(
      (e) => e.eventType === "ModuleChanged" && (e.payload?.module === "worktree" || String(e.entityId).startsWith("wt_")),
    );
    const changedWorkIds = new Set(
      snapshot.events
        .filter((e) => e.eventType === "ModuleChanged" && e.payload?.module === "work" && e.entityId)
        .map((e) => String(e.entityId)),
    );
    revalidateReaderTabs({
      policyEpoch: snapshot.policyEpoch,
      checkWorktrees: hadWorktreeEvent,
      ...(changedWorkIds.size ? { changedWorkIds } : {}),
    });
    if (!appliedInitialUrlRoute) {
      render();
      if (initial) syncUrlFromState("replace");
    }
  } catch (error) {
    if (epoch !== authRevokeEpoch) return;
    const detail = error instanceof Error ? error.message : String(error);
    const authInfo = isAuthOfflineError(error);
    if (authInfo.auth) {
      setOffline("owner_required", { purgeStoredDrafts: authInfo.revoked });
    } else if (canShowReconnectBanner(detail, false)) {
      setTransientOffline(detail);
    } else {
      setOffline(detail);
    }
  }
}

export function scheduleRefresh() {
  if (refreshTimer || queuedRefresh) return;
  refreshTimer = window.setTimeout(() => void refresh(), 90);
}

let offlineReason: string | undefined;
function isAuthOfflineError(error: unknown): { auth: boolean; revoked: boolean } {
  if (error instanceof ApiError) {
    const auth = error.status === 401 || error.status === 403 || error.message === "owner_required";
    return { auth, revoked: error.revoked };
  }
  if (error instanceof Error && error.message === "owner_required") {
    return { auth: true, revoked: false };
  }
  return { auth: false, revoked: false };
}

function canShowReconnectBanner(detail: string, authError: boolean): boolean {
  return (
    !authError &&
    detail !== "owner_required" &&
    ui.snapshot !== null &&
    ui.model !== null &&
    offlineReason !== "owner_required"
  );
}

function syncReconnectBanner() {
  const banner = document.getElementById("reconnectBanner");
  if (!banner) return;
  const zh = language() === "zh-CN";
  const textEl = document.getElementById("reconnectBannerText");
  if (textEl) {
    textEl.textContent = zh
      ? "本地服务暂时断开，正在每 2 秒自动重连 · 当前内容与草稿已保留"
      : "Local service temporarily disconnected. Reconnecting every 2 seconds · Loaded view and drafts are kept";
  }
  const retryBtn = document.getElementById("reconnectBannerRetry");
  if (retryBtn) retryBtn.textContent = zh ? "立即重试" : "Retry now";
}

function hideReconnectBanner() {
  const banner = document.getElementById("reconnectBanner");
  if (!banner) return;
  banner.hidden = true;
  banner.setAttribute("aria-hidden", "true");
}

function showReconnectBanner() {
  const banner = document.getElementById("reconnectBanner");
  if (!banner) return;
  syncReconnectBanner();
  banner.hidden = false;
  banner.setAttribute("aria-hidden", "false");
}

function setTransientOffline(detail: string) {
  clearTimeout(budgetTimer);
  clearTimeout(refreshTimer);
  refreshTimer = 0;
  pendingMessages.clear();
  clearAllTurnProgress();
  ui.connected = false;
  cancelStreamActivity();
  syncNativeTurn();
  offlineReason = detail;
  showReconnectBanner();
  renderConnection();
  clearTimeout(retryTimer);
  retryTimer = window.setTimeout(() => void refresh(), 2000);
}

function offlineCopy(detail: string) {
  const pairing = detail === "owner_required";
  const zh = language() === "zh-CN";
  $("pairLanguage").textContent = zh ? "English" : "中文";
  $("copyConnection").textContent = zh ? "复制命令" : "Copy command";
  $("showOwnerLabel").textContent = zh ? "显示配对码" : "Show code";
  $<HTMLInputElement>("ownerCode").placeholder = zh ? "输入一次性配对码" : "Enter the one-time code";
  $("connectionTitle").textContent = pairing ? tr("Connect your workspace") : tr("Connecting to the local service");
  $("connectionHelp").textContent = pairing
    ? (zh ? "输入启动 Keelbay 时显示的配对码。若已过期，在这台电脑上运行以下命令获取新码。" :
       "Enter the code shown when you started Keelbay. If it expired, run this command on this computer for a new code.")
    : tr("Start Keelbay on this computer.");
  $("connectionCommand").textContent = import.meta.env.DEV
    ? (pairing ? "npm run pair" : "npm run daemon:serve")
    : (pairing ? "keelbay pair" : "keelbay up");
  $("offlineDetail").textContent = pairing
    ? $("ownerCode").hasAttribute("aria-invalid")
      ? tr("The code is invalid or expired. Run the pairing command again.")
      : tr("Only pair a browser you trust. This grants owner access.")
    : (zh ? "暂时无法连接本地服务，每 2 秒重试一次。" : "Local service unavailable. Retrying every 2 seconds.");
}
export function invalidPairingCode() {
  $("ownerCode").setAttribute("aria-invalid", "true");
  offlineCopy("owner_required");
}

onLanguageChange(() => {
  if (!ui.connected && offlineReason) {
    if ($("offline").hidden && offlineReason !== "owner_required") {
      syncReconnectBanner();
      renderConnection();
    } else {
      offlineCopy(offlineReason);
    }
  }
});

function setOffline(detail: string, options?: { purgeStoredDrafts?: boolean }) {
  hideReconnectBanner();
  clearTimeout(budgetTimer);
  clearTimeout(refreshTimer);
  refreshTimer = 0;
  pendingMessages.clear();
  clearAllTurnProgress();
  clearRightWorkbenchOnOffline();
  clearDeliveryWorkbenchOnOffline();
  clearAllWorkDrafts();
  ui.connected = false;
  cancelStreamActivity();
  syncNativeTurn();
  const offline = $("offline");
  offline.hidden = false;
  offline.setAttribute("aria-hidden", "false");
  offline.toggleAttribute("inert", false);
  const contextView = document.getElementById("contextView");
  if (contextView) contextView.hidden = true;
  const resultCatalog = document.getElementById("resultCatalog") as HTMLDialogElement | null;
  if (resultCatalog?.open) resultCatalog.close();
  const pairing = detail === "owner_required";
  $("appShell").inert = true;
  const disconnectBtn = document.getElementById("disconnectOwner");
  if (disconnectBtn) disconnectBtn.hidden = true;
  syncDecision(openDecision(), {});
  syncProgress(openProgress());
  if (pairing) {
    authRevokeEpoch += 1;
    // Defensive full teardown of `#contextView` (timers, grant watchers, selections, DOM) and stale toasts (`harden-check`).
    leaveContextIfOpen();
    dismissToast();
    clearAllComposerDrafts({ purgeStorage: Boolean(options?.purgeStoredDrafts) });
    clearAllWorkDrafts();
    clearCreateWorkDrafts({ purgeStorage: Boolean(options?.purgeStoredDrafts) });
    clearRouteOnRevocation();
    $("inspector").classList.remove("open");
    // Revoke any stray blob: URLs inside workbench/context/dialogs before DOM wipe (`harden-check`).
    for (const node of document.querySelectorAll<HTMLElement>('[src^="blob:"], [href^="blob:"]')) {
      const url = node.getAttribute("src") ?? node.getAttribute("href") ?? "";
      if (url.startsWith("blob:")) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      }
      if (node.hasAttribute("src")) node.removeAttribute("src");
      if (node.hasAttribute("href")) node.removeAttribute("href");
    }
    for (const dialog of document.querySelectorAll<HTMLDialogElement>("dialog[open]")) dialog.close();
    for (const id of [
      "messages",
      "workspaceHome",
      "contextBody",
      "contextError",
      "workstations",
      "activityList",
      "roomList",
      "sessionTree",
      "archivedList",
      "flowTimeline",
      "graphNodes",
      "deliveryBoard",
      "roomSummary",
      "chatContext",
      "turnProgressBar",
      "sendTarget",
      "attentionBar",
      "roomEmpty",
      "paletteList",
      "turnEntries",
      "resultCards",
      "rulesPolicy",
      "memberOptions",
      "discoverOptions",
      "queryMeta",
    ]) {
      const el = document.getElementById(id);
      if (el) {
        clearHtmlCache(el);
        el.replaceChildren();
      }
    }
    for (const id of [
      "viewTitle",
      "viewSubtitle",
      "currentLocation",
      "attachmentPreview",
      "answerWork",
      "deliveryNotice",
      "roomSignName",
      "roomStatus",
      "roomTrustBadge",
      "reconnectBannerText",
      "eventCounter",
      "recordStatus",
      "queryPreview",
      "queryTitle",
      "queryDescription",
      "rulesDescription",
      "rulesValidation",
      "resultScope",
      "resultNotice",
      "resultHint",
      "turnRecipient",
      "turnCoverage",
      "turnState",
      "confirmMessage",
      "nameDescription",
    ]) {
      const el = document.getElementById(id);
      if (el) el.textContent = "";
    }
    const trustBadge = document.getElementById("roomTrustBadge");
    if (trustBadge) trustBadge.title = "";
    const queryDraftPre = document.querySelector<HTMLElement>("#queryDraft pre");
    if (queryDraftPre) queryDraftPre.textContent = "";
    for (const id of ["attachmentPreview", "workAttention", "answerWork", "deliveryNotice", "attentionBar", "roomTrustBar", "roomEmpty", "recordStatus", "queryDraft"]) {
      const el = document.getElementById(id);
      if (el) el.hidden = true;
    }
    const answerBtn = document.getElementById("answerWork");
    if (answerBtn) {
      delete answerBtn.dataset.questionRoom;
      delete answerBtn.dataset.questionWork;
    }
    const noticeBtn = document.getElementById("deliveryNotice");
    if (noticeBtn) {
      delete noticeBtn.dataset.deliveryRoom;
      delete noticeBtn.dataset.deliveryWork;
      delete noticeBtn.dataset.deliveryId;
    }
    for (const id of ["sessionSearch", "paletteInput", "rulesEditor", "confirmInput", "confirmTextarea", "nameInput", "editBody"]) {
      const el = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null;
      if (el) el.value = "";
    }
    const resultSearchInput = document.querySelector<HTMLInputElement>('#resultSearch input[name="query"]');
    if (resultSearchInput) resultSearchInput.value = "";
    delete $("messages").dataset.view;
    ui.snapshot = null;
    ui.model = null;
    ui.needsYou = null;
    ui.inspector = null;
    ui.nameAction = null;
    ui.ruleRoomId = "";
    ui.contextProject = "";
    ui.selectedWorkId = "";
    ui.selectedWorktreeId = "";
    ui.activeReaderTab = "";
    delete $("workspaceHome").dataset.page;
    pendingEarlier = undefined;
    ui.speaking.clear();
    ui.native.clear();
    ui.seenSeq = 0;
    wakeCanvas();
  }
  $("connectOwner").hidden = !pairing;
  if (pairing) {
    $<HTMLInputElement>("showOwnerCode").checked = false;
    $<HTMLInputElement>("ownerCode").type = "password";
    $("ownerCode").focus();
  }
  $("ownerCode").removeAttribute("aria-invalid");
  offlineReason = detail;
  offlineCopy(detail);
  renderConnection();
  clearTimeout(retryTimer);
  if (!pairing) retryTimer = window.setTimeout(() => void refresh(), 2000);
}

function connectStream() {
  cancelStreamActivity();
  const streamEpoch = authRevokeEpoch;
  const gen = streamGeneration;
  const isCurrentStream = () => gen === streamGeneration && streamEpoch === authRevokeEpoch;
  ui.closeStream = openEventStream(
    ui.seenSeq,
    (event) => {
      if (!isCurrentStream()) return;
      if (event.seq <= ui.seenSeq) return;
      ui.seenSeq = event.seq;
      onBusEvent(event);
      scheduleRefresh();
    },
    (open, reason) => {
      if (!isCurrentStream()) return;
      ui.streamOpen = open;
      renderConnection();
      if (open) {
        clearTimeout(streamReconnectTimer);
        streamReconnectTimer = 0;
        return;
      }
      if (!ui.connected) return;
      const silentDrop = reason === "heartbeat_timeout" || (typeof navigator !== "undefined" && navigator.onLine === false);
      if (silentDrop && canShowReconnectBanner("stream_timeout", false)) {
        setTransientOffline("stream_timeout");
      }
      const probeGen = streamGeneration;
      const probeEpoch = authRevokeEpoch;
      const isCurrentProbe = () => probeGen === streamGeneration && probeEpoch === authRevokeEpoch;
      if (activeStreamProbe) activeStreamProbe.abort();
      const ac = new AbortController();
      activeStreamProbe = ac;
      const probeTimer = window.setTimeout(() => ac.abort(), 2_000);
      void api
        .ownerStatus(ac.signal)
        .then((st) => {
          clearTimeout(probeTimer);
          if (activeStreamProbe === ac) activeStreamProbe = null;
          if (!isCurrentProbe()) return;
          if (!st.connected) {
            revokeOwnerSession(Boolean(st.revoked), Boolean(st.revoked));
          } else if (!ui.connected && offlineReason !== "owner_required") {
            void refresh();
          } else if (ui.connected) {
            scheduleRefresh();
            if (reason === "heartbeat_timeout" && !ui.streamOpen && !streamReconnectTimer) {
              streamReconnectTimer = window.setTimeout(() => {
                streamReconnectTimer = 0;
                if (isCurrentProbe() && ui.connected && !ui.streamOpen) connectStream();
              }, 1_000);
            }
          }
        })
        .catch((error) => {
          clearTimeout(probeTimer);
          if (activeStreamProbe === ac) activeStreamProbe = null;
          if (!isCurrentProbe()) return;
          const authInfo = isAuthOfflineError(error);
          if (authInfo.auth) {
            revokeOwnerSession(authInfo.revoked, authInfo.revoked);
          } else if (ui.connected && canShowReconnectBanner("stream_disconnected", false)) {
            setTransientOffline("stream_disconnected");
          } else if (ui.connected) {
            scheduleRefresh();
            if (reason === "heartbeat_timeout" && !ui.streamOpen && !streamReconnectTimer) {
              streamReconnectTimer = window.setTimeout(() => {
                streamReconnectTimer = 0;
                if (isCurrentProbe() && ui.connected && !ui.streamOpen) connectStream();
              }, 2_000);
            }
          }
        });
    },
    {
      snapshot: (frame) => {
        if (!isCurrentStream()) return;
        applyProgressSnapshot(frame);
      },
      delta: (frame) => {
        if (!isCurrentStream()) return;
        applyProgressDelta(frame);
      },
      done: (frame) => {
        if (!isCurrentStream()) return;
        applyProgressDone(frame);
      },
    },
    {
      onResync: (frame) => {
        if (!isCurrentStream()) return;
        const resyncGen = streamGeneration;
        const resyncEpoch = authRevokeEpoch;
        const prevSeenSeq = ui.seenSeq;
        const prevSnap = ui.snapshot;
        void refresh().then(() => {
          if (resyncGen !== streamGeneration || resyncEpoch !== authRevokeEpoch || !ui.connected) return;
          const frameLatest =
            typeof frame.latestSeq === "number" && Number.isSafeInteger(frame.latestSeq) ? frame.latestSeq : 0;
          const snapSeq = ui.snapshot?.lastEventSeq ?? 0;
          const targetSeq = Math.max(snapSeq, frameLatest);
          if (ui.snapshot !== prevSnap || targetSeq > prevSeenSeq) {
            if (targetSeq > ui.seenSeq) ui.seenSeq = targetSeq;
          }
          // Only reconnect when seenSeq strictly advances; otherwise the current stream is already
          // positioned at currentLatestSeq and reconnecting with the same cursor would loop (`CHIEF-V12-P1-02`).
          if (ui.seenSeq > prevSeenSeq) {
            connectStream();
          }
        });
      },
    },
  );
}

function isOwnerLockActive(): boolean {
  if (offlineReason === "owner_required") return true;
  const offlineEl = document.getElementById("offline");
  const connectEl = document.getElementById("connectOwner");
  return Boolean(offlineEl && !offlineEl.hidden && connectEl && !connectEl.hidden);
}

const handleWindowOffline = () => {
  if (isOwnerLockActive()) return;
  if (!ui.connected) return;
  if (canShowReconnectBanner("network_offline", false)) {
    setTransientOffline("network_offline");
  }
};

const handleWindowOnline = () => {
  // Hard security invariant (`web-check`): browser `"online"` event MUST NEVER bypass or downgrade `owner_required` lock screen!
  if (isOwnerLockActive()) return;
  clearTimeout(retryTimer);
  retryTimer = 0;
  if (!ui.connected || !ui.streamOpen) {
    void refresh();
  }
};

let boundNetworkTarget: Pick<Window, "addEventListener" | "removeEventListener"> | null = null;

/** Register browser `offline` / `online` lifecycle listeners with idempotent teardown (`web-check`). */
export function bindNetworkLifecycle(target: Pick<Window, "addEventListener" | "removeEventListener"> = window) {
  if (boundNetworkTarget === target) return;
  unbindNetworkLifecycle();
  target.addEventListener("offline", handleWindowOffline);
  target.addEventListener("online", handleWindowOnline);
  boundNetworkTarget = target;
}

export function unbindNetworkLifecycle() {
  if (!boundNetworkTarget) return;
  boundNetworkTarget.removeEventListener("offline", handleWindowOffline);
  boundNetworkTarget.removeEventListener("online", handleWindowOnline);
  boundNetworkTarget = null;
}

bindNetworkLifecycle(window);

// Release the HTTP/1.1 SSE slot and network listeners on page navigation / bfcache hide so tabs
// never leak connections, listeners, or resurrect stale transient previews when returning via pageshow.
window.addEventListener("pagehide", () => {
  unbindNetworkLifecycle();
  cancelStreamActivity();
  clearAllTurnProgress();
  clearRightWorkbenchOnOffline();
});
window.addEventListener("pageshow", (event) => {
  bindNetworkLifecycle(window);
  if (!ui.connected) {
    if (ui.model && !isOwnerLockActive()) void refresh();
    return;
  }
  if (event.persisted || !ui.closeStream) {
    clearAllTurnProgress();
    connectStream();
    scheduleRefresh();
  }
});

function onBusEvent(event: BusEvent) {
  if (
    event.eventType === "SessionCommunicationChanged" ||
    event.eventType === "SessionBindingChanged" ||
    event.eventType === "MembershipChanged" ||
    event.eventType === "ModuleChanged"
  ) {
    const isWt =
      event.eventType === "ModuleChanged" &&
      (event.payload?.module === "worktree" || String(event.entityId).startsWith("wt_"));
    const changedWorkIds =
      event.eventType === "ModuleChanged" && event.payload?.module === "work" && event.entityId
        ? new Set([String(event.entityId)])
        : undefined;
    revalidateReaderTabs({ checkWorktrees: isWt, ...(changedWorkIds ? { changedWorkIds } : {}) });
  }
  if (event.eventType === "MessageAccepted") pendingMessages.set(event.entityId, event.seq);
  if (event.eventType === "DeliveryAcknowledged") {
    ui.read.set(String(event.payload.recipientSessionId), performance.now() + 2200);
    return;
  }
  if (event.eventType !== "DeliverySubmitted" || !ui.model) return;
  const to = String(event.payload.recipientSessionId);
  const from = event.actorId === "user" ? "user" : (ui.model.sessionByParticipant.get(event.actorId) ?? "user");
  const message = ui.snapshot?.messages.find((m) => m.id === event.payload.messageId);
  ui.packets.push({
    from,
    to,
    roomId: event.conversationId ?? "",
    startedAt: performance.now(),
    artifact: Boolean(message?.parts.some((p) => p.kind === "artifact_ref")),
  });
  ui.receiving.set(to, performance.now() + PACKET_MS);
  wakeCanvas();
}

// ── history paging ────────────────────────────────────────────────────────

export function hasOlder(conversationId: string) {
  return ui.snapshot?.history[conversationId]?.hasMore ?? false;
}

export async function loadOlder(conversationId: string) {
  if (ui.loadingOlder || !ui.snapshot || !hasOlder(conversationId)) return;
  ui.loadingOlder = true;
  pendingEarlier = conversationId;
  try {
    // Paging and event refreshes share one serialized request. The page
    // belongs to the same revision as its receipts and delivery states.
    await refresh();
  } finally {
    ui.loadingOlder = false;
  }
}

// ── native transcript ─────────────────────────────────────────────────────

export async function loadNative(sessionId: string) {
  const epoch = authRevokeEpoch;
  const instance = ui.snapshot?.cursor?.instance;
  const prior = ui.native.get(sessionId);
  const record = await api.native(sessionId);
  if (epoch === authRevokeEpoch && ui.connected && ui.snapshot?.cursor?.instance === instance && ui.native.get(sessionId)===prior &&
      session(sessionId)?.bindingEpoch===record.bindingEpoch && session(sessionId)?.checkpoint?.version===record.checkpoint?.version)
    ui.native.set(sessionId, record);
}
