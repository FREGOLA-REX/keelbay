import { leaveContextIfOpen } from "./actions.js";
import { syncCountdownTimer, syncKeyedChildren, type KeyedNodeSpec } from "./dom-utils.js";
import { language, tr } from "./locale.js";
import {renderWorkspace} from "./workspace.js";
import { $, stateLabels, ui, model, session, room, type VSession } from "./state.js";
import { autoDelegate, escapeHtml, providerGlyph, statusFor, queueFor, plural, setHtml, sinceLabel } from "./format.js";
import { renderOffice } from "./office.js";
import { hostLabel } from "./model.js";
import { renderChat, renderComposer } from "./chat.js";
import { renderTurnProgress } from "./turn-progress.js";
import { renderInspector } from "./inspector.js";
import { renderActivity, renderGraph } from "./flow.js";
import { renderMemberOptions } from "./session-options.js";
import { wakeCanvas } from "./canvas.js";
import { renderDeliveryView, renderWorkbenchSidebar } from "./workbench-delivery.js";
import { revalidateReaderTabs, syncAsideContextOnRender } from "./workbench-reader.js";
import { syncMountedNewAssignment } from "./work-create.js";

/** @-mention token shown in the header; always the real stored alias. */
function mentionAlias(target: VSession) {
  return target.alias;
}

export function render() {
  if (!ui.model) return;
  const offline = $("offline");
  offline.hidden = true;
  $("appShell").inert = false;
  if (ui.connected) {
    const banner = document.getElementById("reconnectBanner");
    if (banner) {
      banner.hidden = true;
      banner.setAttribute("aria-hidden", "true");
    }
  }
  $("openContext").hidden = !ui.snapshot?.modules?.includes("context");
  const disconnectBtn = document.getElementById("disconnectOwner");
  if (disconnectBtn) disconnectBtn.hidden = !ui.connected;
  offline.setAttribute("aria-hidden", "true");
  offline.toggleAttribute("inert", true);
  renderConnection();
  renderSidebar();
  revalidateReaderTabs();
  syncAsideContextOnRender();
  const contextView = $("contextView");
  const contentShell = $("contentShell");
  if (ui.selection.kind === "context") {
    $("workspaceHome").hidden = true;
    contentShell.hidden = true;
    contextView.hidden = false;
    renderTurnProgress();
    ui.freshMessages.clear();
    ui.renderedView = "context";
    syncCountdownTimer();
    wakeCanvas();
    return;
  }
  if (ui.renderedView === "context" || !contextView.hidden || $("contextBody").childElementCount > 0 || ui.followContext) {
    leaveContextIfOpen();
  }
  contextView.hidden = true;
  if (renderWorkspace()) {
    contentShell.hidden = true;
    renderTurnProgress();
    ui.freshMessages.clear();
    ui.renderedView = "workspace";
    syncCountdownTimer();
    wakeCanvas();
    return;
  }
  contentShell.hidden = false;
  contentShell.dataset.activeView = ui.view;
  renderHeader();
  // Lazy view rendering (`DTS-P-UX-12`): render ONLY the active main view so hidden tabs
  // perform zero DOM mutations on incoming room traffic.
  if (ui.view === "delivery") {
    void renderDeliveryView(false);
    syncMountedNewAssignment();
  } else if (ui.view === "room") {
    renderOffice();
    renderActivity();
  } else if (ui.view === "chat") {
    renderChat();
  } else if (ui.view === "flow") {
    renderGraph();
  }
  renderComposer();
  // Sync right-pane labels & visibility on language switch or room change (`ensureRightPaneShell`).
  renderInspector();
  if (($("membersDialog") as HTMLDialogElement).open) renderMemberOptions();
  ui.freshMessages.clear();
  ui.renderedView = ui.view;
  syncCountdownTimer();
  wakeCanvas();
}

export type ConnectionStatusDescriptor = {
  connected: boolean;
  streamOpen: boolean;
  state: "live" | "syncing" | "offline";
  label: string;
};

/** Single source of truth for connection indicators across sidebar footer, `#inspector`, and composer guard (`web-check`). */
export function connectionStatusDescriptor(): ConnectionStatusDescriptor {
  const ok = ui.connected && ui.streamOpen;
  const state: ConnectionStatusDescriptor["state"] = !ui.connected ? "offline" : ok ? "live" : "syncing";
  const label = state === "offline" ? tr("Offline") : state === "live" ? tr("Live") : tr("Reconnecting");
  return { connected: ui.connected, streamOpen: ui.streamOpen, state, label };
}

export function renderConnection() {
  const status = connectionStatusDescriptor();
  const isOffline = status.state === "offline";
  const isSyncing = status.state === "syncing";
  $("connectionDot").classList.toggle("offline", isOffline);
  $("connectionDot").classList.toggle("syncing", isSyncing);
  $("workspaceDot").classList.toggle("offline", isOffline);
  $("connectionLabel").textContent = status.label;
  for (const tag of document.querySelectorAll<HTMLElement>("[data-inspector-conn]")) {
    tag.classList.toggle("offline", isOffline);
    tag.classList.toggle("syncing", isSyncing);
    const dot = tag.querySelector<HTMLElement>(".live-dot");
    if (dot) {
      dot.classList.toggle("offline", isOffline);
      dot.classList.toggle("syncing", isSyncing);
    }
    const labelEl = tag.querySelector<HTMLElement>("[data-inspector-conn-label]");
    if (labelEl) labelEl.textContent = status.label;
  }
  if (ui.model) {
    $("daemonLabel").textContent = `${tr("Local service")} · ${plural(ui.model.sessions.length, "session")}`;
  }
  const send = document.getElementById("sendButton") as HTMLButtonElement | null;
  if (send) {
    const offlineGuarded = !ui.connected;
    send.classList.toggle("is-offline-guarded", offlineGuarded);
    send.setAttribute("aria-disabled", String(send.disabled || offlineGuarded));
    send.title = offlineGuarded
      ? (language() === "zh-CN"
        ? "离线重连中，暂未发送，草稿已保留"
        : "Reconnecting to local service — not sent yet; your draft is kept")
      : "";
  }
}

function syncSessionRowEl(el: HTMLButtonElement, item: VSession) {
  const count = queueFor(item.id).length;
  const active = ui.selection.kind === "session" && ui.selection.id === item.id;
  const status = statusFor(item);
  el.draggable = true;
  el.dataset.session = item.id;
  el.className = `session-row${active ? " active" : ""}${item.enabled ? "" : " is-disabled"}${item.demo ? " is-demo" : ""}`;
  const capability = !item.writable ? (language() === "zh-CN" ? "只读" : "Read-only") : "";
  const agentTag = item.boundAgent ? `${item.boundAgent.name} v${item.boundAgent.revision}` : "";
  const title = `${item.name} · ${stateLabels[status]}${agentTag ? ` · ${agentTag}` : ""}${capability ? ` · ${capability}` : ""}${item.demo ? " · " + tr("Studio demo") : ""}`;
  if (el.title !== title) el.title = title;
  const markup = `<span class="session-dot ${status}"></span><span class="session-body"><span class="session-name">${escapeHtml(item.name)}${item.sameName ? `<small class="session-alias handle-token" dir="ltr">@${escapeHtml(item.alias)}</small>` : ""}${capability ? `<small class="capability-tag">${escapeHtml(capability)}</small>` : ""}${item.demo ? `<small class="demo-tag">${tr("Demo")}</small>` : ""}</span>${agentTag ? `<span class="session-agent-line"><small class="capability-tag session-agent-tag" data-bound-agent="${escapeHtml(item.boundAgent!.agentId)}">${escapeHtml(agentTag)}</small></span>` : ""}</span>${count ? `<span class="queue-count">${count}</span>` : ""}`;
  setHtml(el, markup);
}

function buildProviderSpecs(items: VSession[], prefix: string): KeyedNodeSpec[] {
  const providers = [...new Set(["Codex", "Claude", ...items.map((x) => x.provider)])];
  const specs: KeyedNodeSpec[] = [];
  for (const provider of providers) {
    const group = items.filter((item) => item.provider === provider);
    if (!group.length) continue;
    const safeClass = provider.toLowerCase().replace(/[^a-z0-9_-]/g, "");
    specs.push({
      key: `${prefix}:prov:${provider}`,
      create: () => {
        const el = document.createElement("div");
        el.className = `provider-title ${safeClass}`;
        return el;
      },
      update: (node) => {
        const el = node as HTMLElement;
        el.className = `provider-title ${safeClass}`;
        setHtml(el, `<span class="provider-logo">${escapeHtml(providerGlyph(provider))}</span>${escapeHtml(provider)}`);
      },
    });
    const hosts = [...new Set([...["app", "vscode_cli", "terminal", "headless"].map(hostLabel), ...group.map((x) => x.host)])];
    for (const host of hosts) {
      const members = group.filter((item) => item.host === host);
      if (!members.length) continue;
      specs.push({
        key: `${prefix}:host:${provider}:${host}`,
        create: () => {
          const el = document.createElement("div");
          el.className = "source-group";
          const label = document.createElement("div");
          label.className = "source-label";
          const list = document.createElement("div");
          list.className = "source-list";
          el.append(label, list);
          return el;
        },
        update: (node) => {
          const label = node.firstElementChild as HTMLElement;
          const list = node.lastElementChild as HTMLElement;
          if (label.textContent !== host) label.textContent = host;
          syncKeyedChildren(
            list,
            members.map((item) => ({
              key: `session:${item.id}`,
              create: () => document.createElement("button"),
              update: (row) => syncSessionRowEl(row as HTMLButtonElement, item),
            })),
          );
        },
      });
    }
  }
  return specs;
}

export function renderSidebar() {
  setHtml($("roomList"), model()
    .rooms.map((item) => {
      const demoOnly = item.id === "room_dev" && item.members.length > 0 && item.members.every((id) => session(id)?.demo);
      const questions = ui.snapshot?.roomQuestions?.[item.id];
      const pending = questions ? `<i class="question-dot" role="img" aria-label="${escapeHtml(questionLabel(questions.count))}"></i>` : "";
      return `<button class="room-nav ${ui.selection.kind === "room" && item.id === ui.roomId ? "active" : ""}" data-room="${item.id}" data-drop-room="${item.id}"><span class="room-symbol">${escapeHtml([...item.name][0] ?? "R")}${pending}</span><span title="${escapeHtml(item.label)}">${escapeHtml(item.label)}${demoOnly ? `<small class="demo-tag">${tr("Demo")}</small>` : ""}</span><small>${item.paused ? tr("Paused") : item.members.length}</small></button>`;
    })
    .join(""));
  const query = ($("sessionSearch") as HTMLInputElement).value.trim().toLowerCase();
  const matches = (item: VSession) =>
    `${item.name} ${item.host} ${item.alias} ${item.nativeIdentity}`.toLowerCase().includes(query);
  const live = model().sessions.filter((item) => !item.demo && matches(item));
  const demos = model().sessions.filter((item) => item.demo && matches(item));
  const specs = buildProviderSpecs(live, "live");
  if (demos.length) {
    const forceOpen = Boolean(query) || demos.some((d) => ui.selection.kind === "session" && ui.selection.id === d.id);
    specs.push({
      key: "demo-sessions",
      create: () => {
        const details = document.createElement("details");
        details.className = "demo-sessions";
        const summary = document.createElement("summary");
        summary.innerHTML = "<span></span><small></small>";
        const list = document.createElement("div");
        list.className = "demo-session-list";
        details.append(summary, list);
        return details;
      },
      update: (node) => {
        const details = node as HTMLDetailsElement;
        if (forceOpen) details.open = true;
        const summary = details.firstElementChild as HTMLElement;
        const titleEl = summary.firstElementChild as HTMLElement;
        const countEl = summary.lastElementChild as HTMLElement;
        const label = tr("Studio demo");
        if (titleEl.textContent !== label) titleEl.textContent = label;
        const countStr = String(demos.length);
        if (countEl.textContent !== countStr) countEl.textContent = countStr;
        syncKeyedChildren(details.lastElementChild as HTMLElement, buildProviderSpecs(demos, "demo"));
      },
    });
  }
  syncKeyedChildren($("sessionTree"), specs);
  renderArchived(query);
  renderWorkbenchSidebar(false);
}

function renderArchived(query: string) {
  const all = model().archived;
  const items = all.filter((x) => `${x.name} ${x.provider} ${x.host}`.toLowerCase().includes(query));
  const box = $("archivedSessions") as HTMLDetailsElement;
  box.hidden = !items.length;
  if (query && items.length) box.open = true;
  $("archivedCount").textContent = String(items.length);
  setHtml(
    $("archivedList"),
    items
      .map(
        (x) =>
          `<div class="archived-row" title="${escapeHtml(x.name)} · ${escapeHtml(x.provider)} · ${escapeHtml(x.host)}"><span class="session-name">${escapeHtml(x.name)}<small>${escapeHtml(x.provider)} · ${escapeHtml(x.host)} · ${escapeHtml(sinceLabel(x.archivedAt))}</small></span><button data-restore-session="${escapeHtml(x.id)}" aria-label="${tr("Restore")} ${escapeHtml(x.name)}">${tr("Restore")}</button></div>`,
      )
      .join(""),
  );
}

function questionLabel(count: number) {
  if (language() === "zh-CN") return `有 ${count} 个工作问题等你答复`;
  return count === 1 ? "One work question needs your answer" : `${count} work questions need your answer`;
}

function deliveryLabel(count: number, headline?: string) {
  const zh = language() === "zh-CN";
  if (count === 1 && headline) {
    const clean = headline.trim();
    const short = clean.length > 44 ? clean.slice(0, 44).trimEnd() + "…" : clean;
    return zh ? `已交付 · ${short}` : `Delivered · ${short}`;
  }
  return zh ? `有 ${count} 项工作已交付` : count === 1 ? "1 delivered result ready" : `${count} delivered results ready`;
}

function showQuestions(id?: string) {
  const pending = id ? ui.snapshot?.roomQuestions?.[id] : undefined;
  const deliveryRaw = id ? ui.snapshot?.roomDeliveries?.[id] : undefined;
  const delivery = deliveryRaw && deliveryRaw.unreadCount > 0 ? deliveryRaw : undefined;
  const bar = $("workAttention"),
    button = $("answerWork"),
    notice = $("deliveryNotice");
  bar.hidden = !pending && !delivery;
  button.hidden = !pending;
  const label = pending ? questionLabel(pending.count) : "";
  if (button.textContent !== label) button.textContent = label;
  if (pending) button.dataset.questionRoom = id!;
  else delete button.dataset.questionRoom;
  if (pending && pending.workId) button.dataset.questionWork = pending.workId;
  else delete button.dataset.questionWork;

  notice.hidden = !delivery;
  const dLabel = delivery ? deliveryLabel(delivery.unreadCount, delivery.headline) : "";
  if (notice.textContent !== dLabel) notice.textContent = dLabel;
  if (delivery) notice.dataset.deliveryRoom = id!;
  else delete notice.dataset.deliveryRoom;
  if (delivery?.workId) notice.dataset.deliveryWork = delivery.workId;
  else delete notice.dataset.deliveryWork;
  if (delivery?.deliveryId) notice.dataset.deliveryId = delivery.deliveryId;
  else delete notice.dataset.deliveryId;
}

function renderRoomAuto(roomId: string, direct: boolean, hasWork: boolean) {
  const button = $("roomAuto");
  button.hidden = direct || !roomId || !hasWork;
  if (button.hidden) return;
  const summary = ui.snapshot?.roomAuto?.[roomId];
  const zh = language() === "zh-CN";
  const delegate = autoDelegate(roomId);
  const prefix = zh ? "自动协作" : "Auto";
  let label: string;
  let mode: "off" | "preset" | "custom" = summary?.mode ?? "off";
  if (summary?.mode === "preset" && summary.enabled) {
    const alias = delegate?.alias;
    label = alias ? `${prefix} · @${alias}` : zh ? `${prefix} · 开` : `${prefix} · On`;
  } else if (summary?.mode === "custom") {
    label = zh ? `${prefix} · 自定义` : `${prefix} · Custom`;
  } else {
    mode = "off";
    label = zh ? `${prefix} · 关` : `${prefix} · Off`;
  }
  if (button.textContent !== label) button.textContent = label;
  button.title = delegate ? label + " · " + delegate.name : label;
  button.dataset.autoMode = mode;
  button.setAttribute("aria-pressed", String(mode === "preset"));
}

function renderHeader() {
  const direct = ui.selection.kind === "session";
  const target = direct ? session(ui.selection.id) : undefined;
  const current = room();
  const zh = language() === "zh-CN";
  const isDelivery = !direct && ui.view === "delivery";
  $("currentLocation").textContent = target?.name ?? current.label;
  // UX-POLISH: Topbar breadcrumb already names "Workspace / Room"; keep eyebrow only for direct sessions.
  $("roomEyebrow").hidden = !direct;
  $("roomEyebrow").textContent = target ? `${target.provider} · ${target.host}` : tr("Room");
  $("viewTitle").textContent = target?.name ?? current.label;
  const demo = current.id === "room_dev" && current.members.length > 0 && current.members.every(id => session(id)?.demo);
  $("viewSubtitle").hidden = !target && !demo && current.members.length > 0;
  $("viewSubtitle").textContent = target
    ? `${target.demo ? (zh ? "演示会话" : "Demo session") : target.writable ? (zh ? "私聊" : "Direct chat") : tr("Read-only: you can view its record")} · ${tr("in a room, @")}${mentionAlias(target)}`
    : demo
      ? tr("Demo room · Add a local session to start collaborating.")
      : tr("Sessions from different tools, working in one room.");
  $("viewSubtitle").title = target
    ? `${$("viewSubtitle").textContent ?? ""} · ${tr("alias")} @${target.alias}`
    : ($("viewSubtitle").textContent ?? "");
  const trustBar = document.getElementById("roomTrustBar");
  const trustBadge = document.getElementById("roomTrustBadge");
  if (trustBar && trustBadge) {
    const showSharedBoundaryReader =
      !direct && Boolean(current.id) && current.trustTopology === "shared_boundary" && current.hasExternalReader;
    trustBar.hidden = !showSharedBoundaryReader;
    if (showSharedBoundaryReader) {
      const badgeText = zh ? "共享边界 · 含外部只读读者" : "Shared boundary · External reader";
      if (trustBadge.textContent !== badgeText) trustBadge.textContent = badgeText;
      trustBadge.title = zh
        ? "当前房间处于共享边界模式且存在外部只读读者；你的个人资料卡与私密记忆不会跨此边界共享。"
        : "This room is in shared-boundary mode with an external read-only reader; your private profile card and private memories will not cross this boundary.";
    } else {
      if (trustBadge.textContent) trustBadge.textContent = "";
      if (trustBadge.title) trustBadge.title = "";
    }
  }
  $("roomRulesLabel").textContent = `${tr("Room rules")} v${current.revision}`;
  $("roomRules").title = $("roomRulesLabel").textContent ?? tr("Room rules");
  $("roomRules").setAttribute("aria-label", $("roomRules").title);
  $("addMember").hidden = direct;
  $("roomRules").hidden = direct;
  const modules = ui.snapshot?.modules ?? [];
  const hasWork = modules.includes("work");
  showQuestions(direct ? undefined : current.id);
  renderRoomAuto(current.id, direct, hasWork);
  const moreMenu = $("roomMoreMenu");
  moreMenu.hidden = direct || !current.id;
  const moreLabel = $("roomMoreLabel");
  moreLabel.textContent = zh ? "房间设置 ▾" : "Room ▾";
  const dlvNewBtn = $("dlvNewWorkBtn");
  const isEmptyDelivery = $("deliveryView").dataset.emptyState === "true";
  dlvNewBtn.hidden = !isDelivery || !hasWork || isEmptyDelivery;
  dlvNewBtn.textContent = zh ? "＋ 新建工作" : "＋ New work";
  const dlvRefBtn = $("dlvRefreshBtn");
  dlvRefBtn.hidden = !isDelivery || !hasWork || isEmptyDelivery;
  dlvRefBtn.textContent = zh ? "↻ 刷新交付状态" : "↻ Refresh deliveries";
  // UX-POLISH: Hide redundant "Work" button when user is already on Delivery view!
  $("openWork").hidden = direct || isDelivery || !current.id || !(hasWork || modules.includes("context"));
  $("openWork").textContent = hasWork ? (zh ? "交付工作台" : "Deliveries") : tr("Access");
  ($("wakeMode") as HTMLSelectElement).value = current.mode;
  ($("wakeMode") as HTMLSelectElement).disabled = direct;
  // UX-POLISH: Messaging routing controls (Mode / Pause room delivery) belong to Room/Chat/Flow, not Delivery review.
  const viewControls = $("viewControls");
  viewControls.hidden = direct || isDelivery;
  document.querySelector<HTMLElement>(".wake-control")!.hidden = direct || isDelivery;
  $("pauseRoom").hidden = direct || isDelivery;
  const pause=$("pauseRoom");
  const verb=current.paused?tr("Resume"):tr("Pause");
  const tail = (zh ? "" : " ") + tr("room delivery");
  setHtml(pause, verb + "<span>" + tail + "</span>");
  pause.setAttribute("aria-label", current.paused ? tr("Resume room delivery") : tr("Pause room delivery"));
  pause.title = zh
    ? current.paused
      ? "恢复本房间成员间的消息投递（与“房间自动协作”开关独立）"
      : "暂缓本房间成员间的消息投递（与“房间自动协作”开关独立）"
    : current.paused
      ? "Resume message delivery between room members (independent of Room Auto collaboration)"
      : "Hold message delivery between room members (independent of Room Auto collaboration)";
  pause.setAttribute("aria-pressed",String(current.paused));
  document.querySelector(".main-panel")!.toggleAttribute("data-direct",direct);
  if(ui.renderedView!==ui.view)document.querySelector(".workspace-scroll")!.scrollTop=0;
  for (const button of document.querySelectorAll<HTMLButtonElement>('button[role="tab"][data-view]')) {
    button.tabIndex=button.dataset.view===ui.view?0:-1;
    button.setAttribute("aria-selected", String(button.dataset.view === ui.view));
    button.disabled = direct && button.dataset.view !== "chat";
  }
  $("deliveryView").hidden = ui.view !== "delivery";
  $("roomView").hidden = ui.view !== "room";
  $("chatView").hidden = ui.view !== "chat";
  $("flowView").hidden = ui.view !== "flow";
  $("activityPanel").hidden = ui.view !== "room";
}
