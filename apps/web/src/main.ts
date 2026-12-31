import { openNativeTurn, syncNativeTurn } from "./native-turn.js";
import { writePreference } from "./preferences.js";
import { buildModel } from "./model.js";
import { bindLanguage, language, onLanguageChange, setLanguage, tr } from "./locale.js";
import "./appearance.js";
import { editDraft } from "./drafts.js";
import "./prototype.css";
import "./keelbay.css";
import "./stage.css";
import "./room-post.css";
import "./turn-progress.css";
import "./workbench.css";
import "./viewer/viewer.css";
import { api, API_BASE, type DiscoveredEndpoint } from "./api.js";
import { confirmAction } from "./confirm-dialog.js";
import { bindRouter, syncUrlFromState, type AppRoute } from "./router.js";
import { $, ui, model, session, room, defaultRoomView } from "./state.js";
import { isImeComposing, syncCountdownTimer } from "./dom-utils.js";
import { historyLabel, toast, senderName, modeLabel } from "./format.js";
import { localizeErrorMessage } from "./error-messages.js";
import { act, invalidPairingCode, loadNative, loadOlder, refresh, revokeOwnerSession, scheduleRefresh, setInitialRouteApplier } from "./data.js";
import { render, renderSidebar } from "./render.js";
import { renderOffice } from "./office.js";
import { onTurnProgressSummary } from "./turn-progress.js";
import { renderChat, renderComposer, renderWakePreview, renderMentionMenu, insertMention } from "./chat.js";
import { inspectedMessage, renderInspector } from "./inspector.js";
import { renderGraph } from "./flow.js";
import { bindCanvas, wakeCanvas } from "./canvas.js";
import { selectRoom, selectSession, setLeaveContextHandler, sendFromComposer, previewQuery, demoCollaboration, renameRoom, resendMessage } from "./actions.js";
import { showArtifact, showSnapshot, BUDGET_INPUTS, showRules, validateRules, insertFrontmatter, publishRules, showNameDialog } from "./dialogs.js";
import { renderMemberOptions, showDiscover, renderDiscover } from "./session-options.js";
import { bindPalette, openPalette } from "./palette.js";
import { bindContext,type Tab } from "./context.js";
import { bindResults } from "./result-catalog.js";
import { renderWorkspace } from "./workspace.js";
import { bindWork } from "./work.js";
import {
  bindDeliveryWorkbench,
  ensureDeliveryShell,
  openDeliveryWorkbench,
  reRenderDeliveryOnLanguageChange,
  renderWorkbenchSidebar,
} from "./workbench-delivery.js";
import {
  bindRightWorkbench,
  closeQueryPreviewPane,
  isQueryPreviewOpen,
  isRightPaneOpen,
  openArtifactTab,
  openRightPane,
  reRenderRightPaneOnLanguageChange,
  restoreReaderTabFromUrl,
  setRightTab,
  toggleRightPane,
} from "./workbench-reader.js";

bindLanguage();
// A running tab can outlive a local build. Keep drafts intact and offer
// a manual reload rather than discarding work or retrying a request.
window.addEventListener("vite:preloadError", () => {
  const zh = language() === "zh-CN";
  toast(zh ? "页面组件无法加载。请先保留草稿，再重新加载。" : "A page component could not load. Save your draft before reloading.",
    "error", { label: zh ? "重新加载" : "Reload", run: () => location.reload() });
});
onTurnProgressSummary(() => {
  if (!ui.connected || !ui.snapshot || ui.selection.kind !== "room") return;
  if (ui.view === "room") renderOffice();
  renderInspector();
});
onLanguageChange(() => {
  if (!ui.connected || !ui.snapshot) return;
  ui.model = buildModel(ui.snapshot);
  syncNativeTurn();
  render();
  reRenderDeliveryOnLanguageChange();
  reRenderRightPaneOnLanguageChange();
  contextCtrl.reRenderOnLanguageChange();
});
bindPalette(
  (roomId, messageId) => {
    leaveContext();
    if (ui.selection.kind !== "room" || ui.roomId !== roomId) selectRoom(roomId);
    inspectMessage(messageId);
    $("inspector").querySelector<HTMLButtonElement>("[data-close-inspector]")?.focus({ preventScroll: true });
  },
  () => leaveContext(),
  {
    openContext: (tab) => showContext(tab),
    openCreateWork: (rid) => {
      openWorkInWorkbench(rid);
      workUtil.openCreate(rid);
    },
    openResults: (scope) => showResults(scope),
  },
);

function inspectMessage(id: string) {
  ui.inspector = { kind: "message", id };
  if (!model().messages.some(m => m.id === id)) void refresh();
  setRightTab("details", true);
  $("inspector").classList.add("open");
  renderInspector();
}
const workUtil = bindWork(scheduleRefresh, {
  onOpenWork: (targetRoomId, workId) => openWorkInWorkbench(targetRoomId, workId),
  onOpenNativeSession: (sessionId) => {
    selectSession(sessionId);
    setChatSource("native");
  },
});
const openRoomAccessInWorkbench = (targetRoomId: string, focusMember?: string) => {
  if (!ui.model?.rooms.some((r) => r.id === targetRoomId)) return;
  leaveContext();
  ui.selection = { kind: "room", id: targetRoomId };
  ui.roomId = targetRoomId;
  ui.view = "delivery";
  setNavOpen(false);
  render();
  ensureDeliveryShell();
  workUtil.openAccess(targetRoomId, focusMember);
  syncUrlFromState("push");
};
/** Route all main delivery/acceptance/rework entry points (Context, Room Work, Chat `Open work`,
 * notifications, Workspace Home tasks, Result catalog) into the single `#deliveryView` workbench,
 * preserving return view/scroll/focus (`contract-check`, `DTS-P-UX-14`). */
function openWorkInWorkbench(targetRoomId: string, workId?: string, focusEl?: HTMLElement | null) {
  const resultDlg = document.getElementById("resultCatalog") as HTMLDialogElement | null;
  if (resultDlg?.open) resultDlg.close();
  if (!ui.model?.rooms.some((r) => r.id === targetRoomId)) {
    toast(language() === "zh-CN" ? "该房间或工作已不可访问。" : "That room or work is no longer available.", "error");
    return;
  }
  const prevSelection = { ...ui.selection };
  const prevView = ui.view;
  const prevContextTab = ui.contextTab;
  const prevContextProject = ui.contextProject;
  const scrollEl =
    prevSelection.kind === "workspace"
      ? document.getElementById("workspaceHome")
      : prevSelection.kind === "context"
        ? document.getElementById("contextView")
        : prevView === "chat"
          ? document.getElementById("messages")
          : document.querySelector<HTMLElement>(".workspace-scroll");
  const prevScrollTop = scrollEl?.scrollTop ?? 0;
  const label = () => {
    const curZh = language() === "zh-CN";
    return prevSelection.kind === "workspace"
      ? curZh
        ? "返回工作空间"
        : "Return to workspace"
      : prevSelection.kind === "context"
        ? curZh
          ? "返回上下文"
          : "Return to context"
        : prevView === "chat"
          ? curZh
            ? "返回对话"
            : "Return to chat"
          : curZh
            ? "返回原位置"
            : "Return to prior spot";
  };
  const returnAnchor = {
    focusEl: focusEl ?? null,
    scrollEl,
    scrollTop: prevScrollTop,
    label,
    onReturn: () => {
      if (prevSelection.kind === "context") {
        contextCtrl.open(prevContextTab, prevContextProject);
        return;
      }
      ui.selection = prevSelection;
      if (prevSelection.kind === "room") ui.roomId = prevSelection.id;
      ui.view = prevView;
      render();
      syncUrlFromState("push");
    },
  };
  if (contextCtrl.isOpen()) contextCtrl.close({ restorePrevious: false, pushUrl: false });
  const resultCatalog = document.getElementById("resultCatalog") as HTMLDialogElement | null;
  if (resultCatalog?.open) resultCatalog.close();
  workUtil.close();
  ui.selection = { kind: "room", id: targetRoomId };
  ui.roomId = targetRoomId;
  ui.view = "delivery";
  setNavOpen(false);
  render();
  openDeliveryWorkbench({ workId, returnAnchor });
}
const contextCtrl = bindContext(
  (rid, wid) => openWorkInWorkbench(rid, wid),
  () => render(),
);
const leaveContext = () => {
  contextCtrl.close({ restorePrevious: false, pushUrl: false });
};
setLeaveContextHandler(leaveContext);
const showContext = (tab: Tab = "history", projectId?: string, opts?: { pushUrl?: boolean }) =>
  contextCtrl.open(tab, projectId, opts);
bindDeliveryWorkbench({
  requestRefresh: () => refresh(),
  onOpenCreate: (rid) => workUtil.openCreate(rid),
  onOpenAccess: (rid, member) => workUtil.openAccess(rid, member),
  onOpenResults: (rid, w, mode) => workUtil.openResults(rid, w, mode),
  onCloseWorkUtility: () => workUtil.close(),
  onOpenContextTab: (tab) => showContext(tab),
  onOpenConversation: (rid, view = "delivery", wid) => {
    if (rid.startsWith("dm_")) {
      const sid = rid.slice(3);
      if (session(sid)) selectSession(sid);
      return;
    }
    if (view === "delivery") openWorkInWorkbench(rid, wid);
    else selectRoom(rid, { view });
  },
  onOpenNativeSession: (sid) => {
    selectSession(sid);
    setChatSource("native");
  },
});
bindRightWorkbench({
  onOpenWork: (workId) => {
    leaveContext();
    if (ui.selection.kind !== "room" && ui.roomId) ui.selection = { kind: "room", id: ui.roomId };
    openDeliveryWorkbench({ workId });
  },
  onInspectMessage: (messageId) => inspectMessage(messageId),
});
const showResults = bindResults((rid, wid) => openWorkInWorkbench(rid, wid));
function showWorkspace(projectId = "", pushUrl = true) {
  if (contextCtrl.isOpen()) contextCtrl.close({ restorePrevious: false, pushUrl: false });
  const resultCatalog = document.getElementById("resultCatalog") as HTMLDialogElement | null;
  if (resultCatalog?.open) resultCatalog.close();
  workUtil.close();
  ui.selection = { kind: "workspace", id: projectId };
  ui.inspector = null;
  $("inspector").classList.remove("open");
  setNavOpen(false);
  render();
  if (pushUrl) syncUrlFromState("push");
  $("workspaceHome").focus({ preventScroll: true });
}

function applyRoute(route: AppRoute) {
  if (!ui.connected || !ui.model) return;
  const zh = language() === "zh-CN";
  if (route.kind === "context") {
    showContext(route.tab, route.projectId, { pushUrl: false });
    return;
  }
  if (contextCtrl.isOpen()) contextCtrl.close({ restorePrevious: false, pushUrl: false });
  const resultCatalog = document.getElementById("resultCatalog") as HTMLDialogElement | null;
  if (resultCatalog?.open) resultCatalog.close();
  workUtil.close();
  if (route.kind === "workspace") {
    showWorkspace(route.projectId, false);
    return;
  }
  if (route.kind === "session") {
    if (!session(route.sessionId)) {
      // Fail-closed: revoked/missing session deep link converges cleanly with 0 title/body leak (`D2V2-05`).
      showWorkspace("", false);
      syncUrlFromState("replace", { force: true });
      toast(zh ? "该会话链接已失效或不可访问。" : "That session link is no longer available.", "error");
      return;
    }
    selectSession(route.sessionId, { pushUrl: false });
    if (route.chatSource !== ui.chatSource) setChatSource(route.chatSource, false);
    if (route.readerTab) void restoreReaderTabFromUrl(route.readerTab);
    return;
  }
  // route.kind === "room"
  const roomExists = ui.model.rooms.some((r) => r.id === route.roomId);
  if (!roomExists) {
    // Fail-closed: revoked/missing room deep link converges cleanly with 0 title/body leak (`D2V2-05`).
    if (ui.roomId && ui.model.rooms.some((r) => r.id === ui.roomId)) {
      selectRoom(ui.roomId, { view: defaultRoomView(ui.roomId), pushUrl: false });
    } else {
      showWorkspace("", false);
    }
    syncUrlFromState("replace", { force: true });
    toast(zh ? "该房间链接已失效或不可访问。" : "That room link is no longer available.", "error");
    return;
  }
  ui.roomId = route.roomId;
  ui.selection = { kind: "room", id: route.roomId };
  ui.inspector = null;
  ui.view = route.view;
  render();
  if (route.view === "delivery") {
    openDeliveryWorkbench({ workId: route.workId, worktreeId: route.worktreeId, pushUrl: false });
    if (route.workMode === "create") workUtil.openCreate(route.roomId);
    else if (route.workMode === "access") workUtil.openAccess(route.roomId);
  }
  if (route.readerTab) void restoreReaderTabFromUrl(route.readerTab);
}
bindRouter(applyRoute);
setInitialRouteApplier(applyRoute);

function setChatSource(source: typeof ui.chatSource, pushUrl = true) {
  ui.chatSource = source;
  renderChat();
  if (pushUrl) syncUrlFromState("push");
  if (source === "native" && ui.selection.kind === "session") {
    const id = ui.selection.id;
    void loadNative(id)
      .then(() => ui.selection.id === id && renderChat())
      .catch((error) => toast(localizeErrorMessage(error), "error"));
  }
}

document.addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest("button");
  if (!button || button.disabled || !ui.model) return;
  const data = button.dataset;
  const current = room();
  if(data.project!==undefined)showWorkspace(data.project);
  else if (data.sharedResults !== undefined && ui.selection.kind === "workspace") showResults({ projectId: ui.selection.id || undefined });
  else if (data.roomResults !== undefined && ui.selection.kind === "room" && current.id) showResults({ roomId: current.id });
  else if(data.workPage && $("workspaceHome").contains(button))renderWorkspace(button);
  else if(data.questionRoom)openWorkInWorkbench(data.questionRoom,data.questionWork,button);
  else if(data.deliveryRoom){
    if(!data.deliveryWork && data.deliveryId) void api.tool("work_notification_read",{deliveryId:data.deliveryId}).then(()=>scheduleRefresh()).catch(()=>{});
    openWorkInWorkbench(data.deliveryRoom,data.deliveryWork,button);
  }
  else if(data.showWork&&data.origin)openWorkInWorkbench(data.origin,data.showWork,button);
  else if(data.reviewAccess && data.origin)openRoomAccessInWorkbench(data.origin, data.reviewAccess);
  else if(data.newRoom!==undefined)$("createRoom").click();
  else if(data.contextTab)showContext(data.contextTab as Tab,ui.selection.kind==="workspace"?ui.selection.id:"");
  else if(data.refreshHome!==undefined)render();
  else if (data.room) {
    if (contextCtrl.isOpen()) contextCtrl.close({ restorePrevious: false, pushUrl: false });
    workUtil.close();
    selectRoom(data.room);
  }
  else if (data.session) {
    if (contextCtrl.isOpen()) contextCtrl.close({ restorePrevious: false, pushUrl: false });
    workUtil.close();
    selectSession(data.session);
  }
  else if (data.inspectSession) {
    ui.inspector = { kind: "session", id: data.inspectSession };
    setRightTab("details", true);
    if (ui.view === "room") renderOffice();
    renderInspector();
    if (ui.view === "flow") renderGraph();
  } else if (data.message) {
    inspectMessage(data.message);
  } else if (data.closeInspector !== undefined) {
    ui.inspector = null;
    toggleRightPane(false);
    render();
    if ($("showInspector").offsetWidth) $("showInspector").focus();
  } else if (data.view) {
    ui.view = data.view as typeof ui.view;
    render();
    syncUrlFromState("push");
  } else if (data.openReaderArtifact) {
    void openArtifactTab(data.openReaderArtifact);
  } else if (data.openRules) showRules(data.openRules as "room" | "global", data.origin);
  else if (data.scope) showRules(data.scope as "room" | "global", ui.ruleRoomId);
  else if (data.openMembers !== undefined) $("addMember").click();
  else if (data.runDemo !== undefined) void demoCollaboration();
  else if (data.renameRoom !== undefined) renameRoom();
  else if (data.setTrustTopology) {
    const targetRoomId = data.roomId || current.id;
    const nextMode = data.setTrustTopology === "personal_team" ? "personal_team" : "shared_boundary";
    const zh = language() === "zh-CN";
    void (async () => {
      const ok = await confirmAction({
        title:
          nextMode === "shared_boundary"
            ? zh ? "切回共享边界房间" : "Switch back to Shared boundary"
            : zh ? "切换为个人协同空间" : "Switch to Personal team",
        message:
          nextMode === "shared_boundary"
            ? zh
              ? "将此房间切回严格的共享边界隔离：个人记忆不再在房内共享，未送达的私有投递会立即清理，并同步刷新权限上下文。"
              : "Switch this room back to strict Shared boundary isolation: personal memories will no longer be shared here, pending private deliveries will be cleared immediately, and room permissions will refresh."
            : zh
              ? "切换为个人协同空间要求房内无外部只读读者且无指向房外的活跃跨房共享。后续若加入外部读者或跨房共享，将自动切回共享边界。"
              : "Personal team mode requires zero external readers and zero active outbound cross-room shares. Adding either later will automatically switch this room back to Shared boundary.",
        danger: nextMode === "shared_boundary",
        trigger: button,
      });
      if (!ok) return;
      try {
        await api.setRoomTrustTopology(targetRoomId, nextMode);
        await refresh();
        toast(
          nextMode === "personal_team"
            ? zh ? "已切换为个人协同空间" : "Switched to Personal team"
            : zh ? "已切回共享边界房间" : "Switched back to Shared boundary",
        );
      } catch (err) {
        const code = err instanceof Error ? err.message : String(err);
        const friendly =
          code === "external_reader_present"
            ? zh ? "房内存在外部只读读者，请先移除后再切换为个人协同空间。" : "Remove external read-only readers from this room before switching to Personal team."
            : code === "cross_room_share_present"
              ? zh ? "该房间存在活跃的跨房共享，请先在交接中撤销后再切换为个人协同空间。" : "Revoke active cross-room shares from this room before switching to Personal team."
              : code;
        toast(friendly, "error");
      }
    })();
  }
  else if (data.findSessions !== undefined) {
    ($("membersDialog") as HTMLDialogElement).close();
    void showDiscover();
  }
  else if (data.nativeAccess) {
    const s = session(data.nativeAccess);
    if (!s?.nativeResume || s.bindingEpoch !== Number(data.epoch) || s.nativeResume.revision !== Number(data.revision))
      return toast(tr("Session changed. Check the current connection."));
    const enabled = !s.nativeResume.enabled;
    const revNum = Number(data.revision);
    void (async () => {
      if (
        enabled &&
        !(await confirmAction({
          title: language() === "zh-CN" ? "允许原生继续对话" : "Allow native turns",
          message:
            language() === "zh-CN"
              ? `允许 ${s.name} 在 ${s.provider} 中继续此对话吗？\n\n新回合可能消耗你的账号额度、读取已授权的材料、在此对话中回复，并使用你授予的工作权限。Keelbay 不会代你批准命令或文件编辑。`
              : `Allow ${s.name} to continue this conversation in ${s.provider}?\n\nNew turns may use your account quota, read authorized material, reply in this conversation and use the work permissions you grant. Keelbay will not approve commands or file edits.`,
          trigger: button,
        }))
      )
        return;
      await act(
        () => api.nativeAccess(s.id, s.bindingEpoch, revNum, enabled),
        enabled ? tr("Ready for new messages. Nothing was sent.") : tr("Native turns off. History is still available."),
      );
    })();
  } else if (data.toggleSession) {
    const s = session(data.toggleSession)!;
    void act(() => api.setCommunication(s.id, !s.enabled), `${s.name} · ${s.enabled ? tr("receiving off") : tr("receiving on")}`);
  } else if (data.addSession) {
    const s = session(data.addSession)!;
    if (current.members.length >= 6) return toast(tr("A room shows at most 6 members"));
    const choice = $<HTMLDialogElement>("membersDialog").open ? $<HTMLSelectElement>("joinHistory").value : "";
    const scope = choice === "none" || choice === "since_join" || choice === "full" ? choice : undefined;
    void act(async () => {
      const member = await api.joinRoom(current.id, s.participantId, scope);
      toast(s.name + " · " + historyLabel(member.historyScope));
    });
  } else if (data.leaveSession) removeFromRoom(data.leaveSession, current.id);
  else if (data.makeCoordinator) {
    const s = session(data.makeCoordinator)!;
    void act(() => api.setWakeMode(current.id, "coordinator", s.participantId), tr("New lead set: messages now go to it first"));
  } else if (data.readySession) {
    void act(() => api.markReady(data.readySession!), tr("Marked ready; queued messages go out in order"));
  } else if (data.wakeSession) {
    const s = session(data.wakeSession)!;
    if (!s.enabled || !s.writable) return toast(tr("It has receiving turned off, or is read-only"));
    void act(
      () =>
        api.send(current.id, {
          text: `(Manual wake-up) Please check the latest messages in “${current.name}” and carry on.`,
          target: { kind: "participant", id: s.participantId },
          isManualWake: true,
        }),
      language() === "zh-CN" ? `已唤醒 ${s.name}，不计入自动讨论轮次` : `Woke ${s.name} · doesn't count toward auto rounds`,
    );
  } else if (data.directSession) selectSession(data.directSession);
  else if (data.renameSession) {
    const s = session(data.renameSession)!;
    const native = s.adapterId?.endsWith("-native");
    showNameDialog(
      tr("Rename session"),
      tr("Name"),
      s.name,
      native
        ? language() === "zh-CN" ? `也会更改 ${s.provider} 中的名称，以便应用与命令行保持一致。在原生应用中改名也会同步到这里。` : `Renames it in ${s.provider} too, so its app and CLI show the same title. A rename there shows up here.`
        : tr("Changes the name everyone in Keelbay sees."),
      (name) =>
        act(async () => {
          const result = await api.updateSession(s.id, { displayName: name });
          if (result.nativeRenameError) toast(language() === "zh-CN" ? `已在 Keelbay 中改名。${s.provider} 保留原名称，原因是 ${result.nativeRenameError}` : `Renamed in Keelbay. ${s.provider} kept its old title: ${result.nativeRenameError}`, "error");
          else toast(native ? language() === "zh-CN" ? `已在这里和 ${s.provider} 中改名` : `Renamed here and in ${s.provider}` : tr("Renamed"));
        }),
    );
  } else if (data.archiveSession) {
    const s = session(data.archiveSession)!;
    void act(async () => {
      await api.updateSession(s.id, { archived: true });
      leaveContext();
      ui.selection = { kind: "room", id: ui.roomId };
      ui.inspector = null;
      ui.view = "room";
      syncUrlFromState("push");
      toast(language() === "zh-CN" ? `已归档 ${s.name}，可在侧栏“已归档”中恢复` : `Archived ${s.name} · restore it any time from Archived in the sidebar`, "", {
        label: tr("Undo"),
        run: () => void act(() => api.updateSession(s.id, { archived: false }), language() === "zh-CN" ? `已恢复 ${s.name}` : `${s.name} is back`),
      });
    });
  } else if (data.editMessage) {
    const message = model().messages.find((m) => m.id === data.editMessage)!;
    showNameDialog(
      tr("Edit message"),
      tr("New text"),
      message.text,
      tr("Keeps the message ID and adds a version. Only copies with no submission yet use the new text."),
      (text) => act(() => api.revise(message.id, text), tr("Edit saved")),
      4000, "message",
    );
  }   else if (data.resendMessage) void resendMessage(data.resendMessage);
  else if (data.hideMessage) {
    ui.hidden.add(data.hideMessage);
    const saved = writePreference("keelbay.hidden", JSON.stringify([...ui.hidden]));
    renderChat();
    toast(saved ? tr("Hidden here; the history still has it") : tr("Hidden until reload. History is unchanged."));
  } else if (data.focusTrace) {
    if (ui.inspector?.kind !== "message") return;
    const message = inspectedMessage(ui.inspector.id);
    if (!message || message.direct || message.traceId !== data.focusTrace) return;
    leaveContext();
    ui.traceFilter = message.traceId;
    ui.view = "flow";
    ui.roomId = message.conversationId;
    ui.selection = { kind: "room", id: message.conversationId };
    $("inspector").classList.remove("open");
    render();
    syncUrlFromState("push");
    if ($("showInspector").offsetWidth) $("showInspector").focus();
  } else if (data.showSnapshot) {
    const d = model().deliveries.find((x) => x.id === data.showSnapshot) ??
      model().inspection?.deliveries.find((x) => x.id === data.showSnapshot && x.messageId === ui.inspector?.id);
    if (d?.context)
      void act(async () =>
        showSnapshot(
          await api.context(d.id),
          tr("Message text"),
          language() === "zh-CN" ? `接收人 ${senderName(d.recipient)} · 版本 ${d.messageRevision}` : `For ${senderName(d.recipient)} · Version ${d.messageRevision}`,
          false,
          undefined,
          {
            eyebrow: language() === "zh-CN" ? "历史投递原件" : "Frozen delivery record",
            expandRaw: true,
          },
        ),
      );
  } else if (data.reviewRetry) {
    const d=model().deliveries.find(x=>x.id===data.reviewRetry);
    if (!d?.submissionId || d.state!=="uncertain" || d.overrideOf) return;
    showNameDialog(tr("Risk of duplicate execution"), tr("Why send again?"), "",
      language() === "zh-CN" ? `${senderName(d.recipient)} 可能已收到版本 ${d.messageRevision}。Keelbay 无法撤销此前执行的操作。` : `${senderName(d.recipient)} may have received version ${d.messageRevision}. An earlier action cannot be undone by Keelbay.`,
      async reason => {
        if (
          !reason.trim() ||
          !(await confirmAction({
            title: tr("Risk of duplicate execution"),
            message: tr("Accept the risk that this runs twice and send the same version once more?"),
            danger: true,
            trigger: button,
          }))
        )
          return;
        return act(async()=>{
          const result=await api.retryUncertain(d.id,d.submissionId!,d.recipient,reason);
          toast(!result.overrideOf ? tr("Found a receipt. No duplicate was sent.") : tr("Check both submissions before taking further action."));
        });
      }, 1024);
  } else if (data.queueInIde) {
    const d = model().deliveries.find(x => x.id === data.queueInIde);
    if (d?.canQueueInIde) void act(async () => {
      const result = await api.queueInIde(d.id, d.messageRevision, d.submissionId);
      toast(result.state === "submitted" ? tr("Codex accepted the message into its queue") :
        result.state === "uncertain" ? tr("Checking the queue. Do not resend.") : tr("Queue unavailable"));
    });
  } else if (data.cancelDelivery) {
    void act(() => api.cancelDelivery(data.cancelDelivery!), tr("Delivery cancelled · the message stays in the history"));
  } else if (data.confirmBinding) {
    void act(() => api.confirmBinding(data.confirmBinding!), tr("New identity confirmed · held messages go to it now"));
  } else if (data.interruptSession) {
    void act(async () => {
      const { interrupted } = await api.interrupt(data.interruptSession!);
      toast(interrupted ? tr("Stopped its current turn") : tr("No turn is running"));
    });
  } else if (data.nativeTurn) {
    openNativeTurn(data.nativeTurn);
  } else if (data.nativeSession) {
    workUtil.close();
    selectSession(data.nativeSession);
    setChatSource("native");
  } else if (data.chatSource) {
    setChatSource(data.chatSource as typeof ui.chatSource);
  } else if (data.loadOlder) {
    void loadOlder(data.loadOlder).then(() => { if (ui.connected && ui.model && ui.view === "chat") renderChat(); });
    renderChat();
  } else if (data.artifact) void showArtifact(data.artifact);
  else if (data.fileVersion) void showArtifact(data.fileVersion);
  else if (data.restoreSession) {
    const s = model().archived.find((x) => x.id === data.restoreSession)!;
    void act(() => api.updateSession(s.id, { archived: false }), language() === "zh-CN" ? `已恢复 ${s.name} 及其房间关系` : `${s.name} is back, with its rooms`);
  } else if (data.register) {
    const e = JSON.parse(data.register) as DiscoveredEndpoint;
    void act(async () => {
      await api.registerSession({
        provider: e.provider,
        host: e.host,
        harness: e.harness,
        nativeIdentity: e.nativeSessionId,
        displayName: e.displayName,
        adapterId: e.adapterId,
        workdir: e.workdir,
      });
      renderDiscover((await api.discover()).endpoints);
    }, tr("Added. Drag it into a room or chat with it directly"));
  } else if (data.mention) insertMention(data.mention);
  else if (data.eventInfo) toast(data.eventInfo);
});

($("sessionSearch") as HTMLInputElement).addEventListener("input", renderSidebar);
$("workspaceButton").onclick=()=>showWorkspace();
$("workspaceCrumb").onclick=()=>showWorkspace();
$("projectsNav").onclick=()=>{setNavOpen(false);showContext("projects")};
$("showInspector").addEventListener("click", () => {
  toggleRightPane();
  if (isRightPaneOpen()) {
    openRightPane();
    $("inspector").querySelector<HTMLButtonElement>("[data-close-inspector], [data-right-tab]")?.focus({ preventScroll: true });
  }
});
$("refreshWorktrees")?.addEventListener("click", () => renderWorkbenchSidebar(true));

const narrowNavigation = matchMedia("(max-width: 900px)");
let navAnimTimer: ReturnType<typeof setTimeout> | undefined;
function setNavOpen(open: boolean, animate = false) {
  const shell = $("appShell");
  const previous = shell.classList.contains("nav-open");
  const drawer = open && narrowNavigation.matches;
  clearTimeout(navAnimTimer);
  if (animate && narrowNavigation.matches && drawer !== previous) {
    shell.classList.add("nav-animating");
    navAnimTimer = setTimeout(() => shell.classList.remove("nav-animating"), 260);
  } else {
    shell.classList.remove("nav-animating");
  }
  shell.classList.toggle("nav-open", drawer);
  $("navToggle").setAttribute("aria-expanded", String(drawer));
  $("navScrim").hidden = !drawer;
  $("sidebar").inert = narrowNavigation.matches && !drawer;
  document.querySelector<HTMLElement>(".workspace-main")!.inert = drawer;
  if (drawer) $("navClose").focus();
  else if (previous && narrowNavigation.matches) $("navToggle").focus();
}
setNavOpen(false);
narrowNavigation.addEventListener("change", () => setNavOpen(false));
document.addEventListener("keydown", (event) => {
  if (isImeComposing(event)) return;
  if (event.key === "Escape" && $("appShell").classList.contains("nav-open") && !document.querySelector("dialog[open]")) {
    setNavOpen(false, true);
    event.stopImmediatePropagation();
  }
});
document.addEventListener("keydown", (event) => {
  if (isImeComposing(event)) return;
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  const target = event.target as HTMLElement | null;
  if (!target?.matches('[role="tab"]')) return;
  const list = target.closest<HTMLElement>('.tabs, #fileTabs, [role="tablist"]');
  if (!list) return;
  const tabs = [...list.querySelectorAll<HTMLButtonElement>('[role="tab"]:enabled')];
  const i = tabs.indexOf(target as HTMLButtonElement);
  if (i < 0) return;
  event.preventDefault();
  const dest = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (i + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
  tabs[dest]!.focus();
  tabs[dest]!.click();
});
$("navToggle").addEventListener("click", () => setNavOpen(!$("appShell").classList.contains("nav-open"), true));
$("navClose").addEventListener("click", () => setNavOpen(false, true));
$("navScrim").addEventListener("click", () => setNavOpen(false, true));
document.addEventListener("click", (event) => {
  if (!$("appShell").classList.contains("nav-open")) return;
  const target = event.target as HTMLElement;
  if (target.closest("[data-room],[data-session],#createRoom,#createSession")) setNavOpen(false, true);
});
$("viewAllMessages").addEventListener("click", () => {
  ui.view = "chat";
  render();
  syncUrlFromState("push");
});
$("disconnectOwner").addEventListener("click", () => {
  void (async () => {
    const dlg = document.getElementById("appearanceDialog") as HTMLDialogElement | null;
    if (dlg?.open) dlg.close();
    const zh = language() === "zh-CN";
    const ok = await confirmAction({
      title: zh ? "断开此浏览器连接" : "Disconnect this browser",
      message: zh
        ? "确认断开当前浏览器会话？所有已打开的 Keelbay 标签页都将立即锁定并清空画面，需要重新输入一次性配对码。"
        : "Disconnect this browser session? Every open Keelbay tab will immediately lock and clear its screen until paired again.",
      confirmLabel: zh ? "立即断开" : "Disconnect",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.disconnectOwner();
    } catch {
      // Even if request fails, clear local browser session fail-closed.
    }
    revokeOwnerSession(true);
  })();
});
$("openWork").addEventListener("click", () => {
  const rid = room().id;
  if (!rid) return;
  if (ui.snapshot?.modules?.includes("work")) {
    openWorkInWorkbench(rid);
  } else {
    openRoomAccessInWorkbench(rid);
  }
});
$("reconnect").addEventListener("click", () => {
  ui.connected = false;
  void refresh();
});
$("reconnectBannerRetry").addEventListener("click", () => {
  ui.connected = false;
  void refresh();
});
const closeRoomMoreMenu = () => {
  const menu = document.getElementById("roomMoreMenu") as HTMLDetailsElement | null;
  if (menu?.open) menu.open = false;
};
// ux-check: Dynamically clamp `.room-more-popover` inside `[8px, vw - 8px]` on open so
// mobile/narrow viewports (320px/390px, empty or non-empty rooms) never clip off-screen.
const roomMoreMenuEl = document.getElementById("roomMoreMenu") as HTMLDetailsElement | null;
roomMoreMenuEl?.addEventListener("toggle", () => {
  const pop = roomMoreMenuEl.querySelector<HTMLElement>(".room-more-popover");
  if (!pop) return;
  pop.style.transform = "";
  if (!roomMoreMenuEl.open) return;
  const vw = window.innerWidth;
  const rect = pop.getBoundingClientRect();
  let shift = 0;
  if (rect.right > vw - 8) shift -= rect.right - (vw - 8);
  if (rect.left + shift < 8) shift += 8 - (rect.left + shift);
  if (shift !== 0) pop.style.transform = `translateX(${Math.round(shift)}px)`;
});
document.addEventListener("click", (event) => {
  const menu = document.getElementById("roomMoreMenu") as HTMLDetailsElement | null;
  if (!menu?.open) return;
  if (!menu.contains(event.target as Node)) menu.open = false;
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeRoomMoreMenu();
});
$("addMember").addEventListener("click", () => {
  closeRoomMoreMenu();
  const zh = language() === "zh-CN";
  $("joinHistoryLabel").textContent = zh ? "消息历史" : "Message history";
  const choices = zh ? ["默认 · 重新加入时仅限加入后", "仅加入后", "全部历史", "不开放历史"]
    : ["Default · only new messages on rejoin", "From now on", "Full history", "No history"];
  $("joinHistory").replaceChildren(...["", "since_join", "full", "none"].map((k,i) => new Option(choices[i], k)));
  renderMemberOptions();
  ($("membersDialog") as HTMLDialogElement).showModal();
});
$("roomDropZone").addEventListener("click", () => $("addMember").click());
$("roomDropZone").addEventListener("keydown", (event) => {
  if (isImeComposing(event)) return;
  if (event.key === "Enter") $("addMember").click();
});
$("roomEmpty").addEventListener("click", (event) => {
  const action = (event.target as HTMLElement).closest<HTMLElement>("[data-empty-action]")?.dataset.emptyAction;
  if (action === "members") $("addMember").click();
  else if (action === "discover") void showDiscover();
});
$("roomAuto").addEventListener("click", () => {
  closeRoomMoreMenu();
  openRoomAccessInWorkbench(room().id, "auto");
});
$("roomRules").addEventListener("click", () => {
  closeRoomMoreMenu();
  showRules("room");
});
$("globalRules").addEventListener("click", () => showRules("global"));
$("publishRules").addEventListener("click", () => void publishRules());
$("previewQuery").addEventListener("click", () => void previewQuery());
$("demoCollaboration").addEventListener("click", () => void demoCollaboration());
$("createSession").addEventListener("click", () => void showDiscover());
$("viewTitle").addEventListener("dblclick", () => {
  if (ui.model && ui.selection.kind === "room") renameRoom();
});
$("pauseRoom").addEventListener("click", () => {
  const current = room();
  void act(() => api.setPaused(current.id, !current.paused), current.paused ? tr("Room delivery resumed · held messages are rechecked") : tr("Room delivery paused · new deliveries are held"));
});
$("wakeMode").addEventListener("change", (event) => {
  const mode = (event.target as HTMLSelectElement).value;
  const current = room();
  const lead = current.coordinator ? session(current.coordinator)?.participantId : undefined;
  void act(
    () => api.setWakeMode(current.id, mode, lead),
    mode === "coordinator"
      ? tr("Coordinator mode: your messages go to the lead first")
      : mode === "swarm"
        ? tr("Open floor: whoever is @-mentioned replies")
        : `${language() === "zh-CN" ? "已切换为" : "Switched to"} ${modeLabel(mode)}`,
  );
});
$("traceFilter").addEventListener("change", (event) => {
  ui.traceFilter = (event.target as HTMLSelectElement).value;
  renderGraph();
});
$("pauseAnimation").addEventListener("click", () => {
  ui.animationPaused = !ui.animationPaused;
  renderGraph();
  wakeCanvas();
});
$("attachFile").addEventListener("click", () => $("fileInput").click());
$("fileInput").addEventListener("change", () => {
  const file = ($("fileInput") as HTMLInputElement).files?.[0];
  if (!file) return;
  if (file.size > 8 * 1024 * 1024) return toast(tr("Attachments can be up to 8 MiB"), "error");
  editDraft(file);
  renderComposer();
});
$("attachmentPreview").addEventListener("click", (event) => {
  if ((event.target as HTMLElement).closest("#removeAttachment")) {
    editDraft(null);
    ($("fileInput") as HTMLInputElement).value = "";
    renderComposer();
  }
});
$("composer").addEventListener("submit", (event) => {
  event.preventDefault();
  void sendFromComposer();
});
$("messageInput").addEventListener("input", () => {
  ui.mentionIndex = 0;
  $("composer").classList.toggle("has-draft", ($("messageInput") as HTMLTextAreaElement).value.trim().length > 0 || !$("attachmentPreview").hidden);
  renderMentionMenu();
  renderWakePreview();
});
$("messageInput").addEventListener("keydown", (event) => {
  if (isImeComposing(event)) return;
  const menu = $("mentionMenu");
  if (!menu.hidden) {
    const items = [...menu.querySelectorAll<HTMLButtonElement>("[data-mention]")];
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      ui.mentionIndex = (ui.mentionIndex + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      renderMentionMenu();
      return;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      event.preventDefault();
      insertMention(items[ui.mentionIndex]!.dataset.mention!);
      return;
    }
    if (event.key === "Escape") {
      menu.hidden = true;
      return;
    }
  }
  if ((event.ctrlKey || event.metaKey) && event.key === "Enter") ($("composer") as HTMLFormElement).requestSubmit();
});
$("messageInput").addEventListener("blur", () => setTimeout(() => ($("mentionMenu").hidden = true), 150));
$("createRoom").addEventListener("click", () =>
  showNameDialog(tr("New room"), tr("Room name"), "", tr("Then drag sessions in from the left. New rooms start in open-floor mode."), async (name) => {
    try {
      const created = await api.createRoom(name);
      await refresh();
      ui.view = "room";
      selectRoom(created.id);
      toast(tr("Room created"));
    } catch (error) {
      toast(localizeErrorMessage(error), "error");
    }
  }, null, "create"),
);
// Native required validation treats an all-whitespace string as nonempty.
document.addEventListener("input", event => {
  const field = event.target;
  if ((field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) &&
    field.matches("#nameInput, #editBody, #newAssignment [name=objective], #contextForm [name=title]")) {
    field.setCustomValidity(field.value && !field.value.trim()
      ? language() === "zh-CN" ? "请输入非空内容。" : "Enter more than just spaces." : "");
  }
}, true);
$("nameForm").addEventListener("keydown", (event) => {
  if (isImeComposing(event)) {
    if (event.key === "Enter") event.preventDefault();
    return;
  }
});
$("nameForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const editor = $<HTMLTextAreaElement>("editBody");
  const value = editor.disabled ? $<HTMLInputElement>("nameInput").value.trim() : editor.value;
  if (!value) return;
  ($("nameDialog") as HTMLDialogElement).close();
  void ui.nameAction?.(value);
});
$("closeName").addEventListener("click", () => ($("nameDialog") as HTMLDialogElement).close());

// Sessions drag in from the sidebar; members drag back out to it (or onto another room to move there).
const MEMBER_DRAG = "text/keelbay-member";
const dropTarget = (event: DragEvent) => {
  const member = Boolean(event.dataTransfer?.types.includes(MEMBER_DRAG));
  const el = (event.target as HTMLElement).closest<HTMLElement>(member ? "[data-drop-room],.sidebar" : "#roomDropZone,[data-drop-room],#office");
  // the member's own room is where it already is
  return { member, el: member && el?.dataset.dropRoom === ui.roomId ? null : el };
};
document.addEventListener("dragstart", (event) => {
  const source = event.target as HTMLElement;
  const member = source.closest<HTMLElement>("[data-drag-member]")?.dataset.dragMember;
  if (member && event.dataTransfer) {
    event.dataTransfer.setData(MEMBER_DRAG, JSON.stringify({ session: member, room: ui.roomId }));
    event.dataTransfer.effectAllowed = "move";
    document.body.classList.add("dragging-member");
    return;
  }
  const id = source.closest<HTMLElement>("[data-session]")?.dataset.session;
  if (id) event.dataTransfer?.setData("text/keelbay-session", id);
});
document.addEventListener("dragend", () => document.body.classList.remove("dragging-member"));
document.addEventListener("dragover", (event) => {
  const { el } = dropTarget(event);
  if (!el) return;
  event.preventDefault();
  el.classList.add("drag-over");
});
document.addEventListener("dragleave", (event) =>
  (event.target as HTMLElement).closest("#roomDropZone,[data-drop-room],#office,.sidebar")?.classList.remove("drag-over"),
);
document.addEventListener("drop", (event) => {
  const { member, el: target } = dropTarget(event);
  document.body.classList.remove("dragging-member");
  if (!target || !ui.model) return;
  event.preventDefault();
  target.classList.remove("drag-over");
  if (member) return dropMember(event, target.dataset.dropRoom);
  const id = event.dataTransfer?.getData("text/keelbay-session");
  const s = id ? session(id) : undefined;
  if (!s) return;
  const roomId = target.dataset.dropRoom ?? ui.roomId;
  if (room(roomId).members.includes(s.id)) return toast(tr("It is already in the room"));
  void act(async () => {
    await api.joinRoom(roomId, s.participantId);
    leaveContext();
    ui.roomId = roomId;
    ui.selection = { kind: "room", id: roomId };
    syncUrlFromState("push");
  }, `${s.name} ${language() === "zh-CN" ? "已加入" : "joined"} ${room(roomId).name}`);
});

function dropMember(event: DragEvent, toRoom?: string) {
  const { session: id, room: fromRoom } = JSON.parse(event.dataTransfer?.getData(MEMBER_DRAG) || "{}") as { session?: string; room?: string };
  const s = id ? session(id) : undefined;
  if (!s || !fromRoom || !room(fromRoom).members.includes(s.id)) return;
  if (!toRoom) return removeFromRoom(s.id, fromRoom);
  const target = room(toRoom);
  const wasThere = target.members.includes(s.id);
  if (!wasThere && target.members.length >= 6) return toast(tr("A room shows at most 6 members"));
  const restore = rejoin(fromRoom, s.id);
  void act(async () => {
    if (!wasThere) await api.joinRoom(toRoom, s.participantId);
    await api.leaveRoom(fromRoom, s.participantId);
    if (ui.inspector?.id === s.id) ui.inspector = null;
  }).then((ok) =>
    ok && toast(language() === "zh-CN" ? `${s.name} 已移至 ${target.name}，原会话保持不变` : `${s.name} moved to ${target.name}. Its session is untouched`, "", {
      label: tr("Undo"),
      run: () =>
        void act(async () => {
          await restore();
          if (!wasThere) await api.leaveRoom(toRoom, s.participantId);
        }, `${s.name} ${language() === "zh-CN" ? "已回到" : "is back in"} ${room(fromRoom).name}`),
    }),
  );
}

/** Leaving only ends the membership: the session, its memory and its other rooms are untouched. */
function removeFromRoom(sessionId: string, roomId: string) {
  const s = session(sessionId)!;
  const name = room(roomId).name;
  const restore = rejoin(roomId, s.id);
  void act(async () => {
    await api.leaveRoom(roomId, s.participantId);
    if (ui.inspector?.id === s.id) ui.inspector = null;
  }).then((ok) =>
    ok && toast(language() === "zh-CN" ? `${s.name} 已退出 ${name}，原会话保持不变` : `${s.name} left ${name}. Its session is untouched`, "", {
      label: tr("Undo"),
      run: () => void act(restore, `${s.name} ${language() === "zh-CN" ? "已回到" : "is back in"} ${name}`),
    }),
  );
}

/** Captures the room before a member leaves so Undo also hands the lead back if it was theirs. */
function rejoin(roomId: string, sessionId: string) {
  const { mode, coordinator } = room(roomId);
  const participantId = session(sessionId)!.participantId;
  return async () => {
    await api.joinRoom(roomId, participantId);
    if (coordinator === sessionId) await api.setWakeMode(roomId, mode, participantId);
  };
}
document.addEventListener("keydown", (event) => {
  if (isImeComposing(event)) return;
  if(document.querySelector("dialog[open]"))return;
  if (event.key === "Escape" && isQueryPreviewOpen()) {
    event.preventDefault();
    closeQueryPreviewPane();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
    setNavOpen(false);
    event.preventDefault();
    openPalette();
    return;
  }
  const typing = (event.target as HTMLElement).closest("input, textarea, select, [contenteditable]");
  if (typing || event.metaKey || event.ctrlKey || event.altKey || $("appShell").classList.contains("nav-open")) return;
  const views = { "1": "delivery", "2": "room", "3": "chat", "4": "flow" } as const;
  if (event.key in views) {
    if (contextCtrl.isOpen()) contextCtrl.close({ restorePrevious: false, pushUrl: false });
    if (ui.selection.kind !== "room") ui.selection = { kind: "room", id: ui.roomId };
    ui.view = views[event.key as keyof typeof views];
    render();
    syncUrlFromState("push");
  } else if (event.key === "/" && ui.selection.kind!=="workspace" && ui.selection.kind!=="context") {
    event.preventDefault();
    $("messageInput").focus();
  } else if (event.key === "Escape" && (ui.inspector || $("inspector").classList.contains("open"))) {
    ui.inspector = null;
    toggleRightPane(false);
    render();
    if ($("showInspector").offsetWidth) $("showInspector").focus();
  }
});
// WCAG 3.2.1 (`DTS-P-UX-13`): focusing `#sessionSearch` filters the sidebar directly without hijacking focus into `#palette` (`Cmd/Ctrl+K`).
document.addEventListener("click", (event) => {
  const suggestion = (event.target as HTMLElement).closest<HTMLElement>("[data-suggest]");
  if (!suggestion) return;
  const input = $("messageInput") as HTMLTextAreaElement;
  input.value = suggestion.dataset.suggest!;
  input.focus();
  renderWakePreview();
});
$("sendTarget").addEventListener("change", () => {
  editDraft();
  renderComposer();
});
$("rulesEditor").addEventListener("input", () => void validateRules());
for (const input of BUDGET_INPUTS) $(input.id).addEventListener("input", () => void validateRules());
$("insertFrontmatter").addEventListener("click", insertFrontmatter);
// Live countdowns for rate-limited holds run strictly on demand (`UX-PRE-04`):
// zero background intervals when no countdown element is present in the DOM.
syncCountdownTimer();
window.addEventListener("focus", () => {
  if (ui.connected) scheduleRefresh();
});

$("showOwnerCode").onchange = () => {
  $<HTMLInputElement>("ownerCode").type = $<HTMLInputElement>("showOwnerCode").checked ? "text" : "password";
};
$("pairLanguage").onclick = () => setLanguage(language() === "zh-CN" ? "en" : "zh-CN");
$("copyConnection").onclick = async () => {
  try {
    await navigator.clipboard.writeText($("connectionCommand").textContent ?? "");
    $("copyConnection").textContent = language() === "zh-CN" ? "已复制" : "Copied";
  } catch {
    const range = document.createRange();
    range.selectNodeContents($("connectionCommand"));
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
  }
};
$("connectOwner").addEventListener("submit", async event => {
  event.preventDefault();
  const field = $("ownerCode") as HTMLInputElement;
  try {
    await api.connect(field.value);
    field.value = "";
    await refresh();
  } catch {
    invalidPairingCode();
    field.select();
  }
});
async function connectWorkspace() {
  const code = new URLSearchParams(location.hash.slice(1)).get("connect");
  if (code !== null) {
    history.replaceState(null, "", location.pathname + location.search);
    if (window.top === window && !API_BASE) {
      try {
        await api.connect(code);
      } catch {
        // A used or expired code falls back to the regular pairing screen.
      }
    }
  }
  await refresh();
}

// dag-ui: Auto-pair when `#connect=<code>` is updated on an already-open lock screen without full reload.
window.addEventListener("hashchange", () => {
  if (!ui.connected && new URLSearchParams(location.hash.slice(1)).has("connect")) {
    void connectWorkspace();
  }
});

// dag-ui / dag-ui: Track live Composer + turn-progress chrome height into `--composer-inset`
// so `.delivery-view` and `.workspace-scroll` always reserve exact clearance without polling.
function bindComposerInsetObserver() {
  const shell = document.getElementById("contentShell");
  const composer = document.getElementById("composer");
  const progressBar = document.getElementById("turnProgressBar");
  if (!shell || !composer) return;
  const syncInset = () => {
    const compH = Math.ceil(composer.getBoundingClientRect().height || 0);
    const barH = progressBar && !progressBar.hidden ? Math.ceil(progressBar.getBoundingClientRect().height || 0) : 0;
    const total = Math.max(52, compH + barH);
    shell.style.setProperty("--composer-inset", `${total}px`);
  };
  syncInset();
  if (typeof ResizeObserver === "function") {
    const ro = new ResizeObserver(syncInset);
    ro.observe(composer);
    if (progressBar) ro.observe(progressBar);
  }
  window.addEventListener("resize", syncInset, { passive: true });
}

bindComposerInsetObserver();
bindCanvas();
void connectWorkspace();
