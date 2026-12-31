import { syncKeyedChildren } from "./dom-utils.js";
import { activitySummary, focusWorkPage, workAnchors, workSections } from "./work-overview.js";
import { statusLabel } from "./context-views.js";
import type { WorkOverview } from "@keelbay/core";
import { language, tr } from "./locale.js";
import "./workspace.css";
import { decisionLabel, replyDecision } from "./acceptance.js";
import { api } from "./api.js";
import type { Overview } from "./context-model.js";
import type { Learning } from "./learning-model.js";
import { setVersionText } from "./original-text.js";
import { syncUrlFromState } from "./router.js";
import { $, model, ui } from "./state.js";
import { escapeHtml as h, plural, timeLabel, toast } from "./format.js";

const link = (tab: string, label: string) =>
  `<button type="button" class="home-link" data-context-tab="${tab}">${label}<span aria-hidden="true"> ↗</span></button>`;
const section = (title: string, content: string, extra = "") =>
  `<section class="home-section"><header><h2>${h(title)}</h2>${extra}</header>${content}</section>`;
function draw(catalog: Overview | undefined, board: WorkOverview, learning?: Learning) {
  const { rooms, sessions, messages } = model();
  const projects = catalog?.projects.filter((p) => !p.archived) ?? [];
  const id = ui.selection.id;
  const project = projects.find((p) => p.id === id);
  if (id && !project)
    return `<div class="home-wrap"><button class="button secondary" data-project="">${tr("← Overview")}</button><p role="status">${tr("This project is unavailable. Return to the workspace to see current projects.")}</p></div>`;
  const includes = (s: string) => !project || project.sources.includes(s);
  const connected = sessions.filter((s) => includes(s.id));
  const recent = new Map<string, (typeof messages)[number]>();
  for (const m of messages) if (!m.assignment) recent.set(m.conversationId, m);
  const list = rooms
    .filter((r) => includes(r.id))
    .sort((a, b) => (recent.get(b.id)?.at ?? 0) - (recent.get(a.id)?.at ?? 0));
  const empty = !sessions.length && !rooms.length && !id;
  const status = empty && !Object.keys(board).length
    ? tr("Connect a session or create a room. You choose what to share.")
    : activitySummary(board);
  const sources = catalog?.sources.filter((s) => includes(s.id) && s.enabled) ?? [];
  const decisions =
    learning?.versions.filter(
      (v) => v.active && v.mode === "memory" && v.scope.kind === "project" && v.scope.id === id && v.content,
    ) ?? [];
  const activeAccess =
    catalog?.grants.filter((g) => (!id || g.projectId === id) && ["active", "offered"].includes(g.state)) ?? [];
  const handoffs = activeAccess.filter(g => !g.automatic);
  const automatic = activeAccess.length - handoffs.length;
  const learningAccess = automatic ? `<p>${language() === "zh-CN" ? "自动学习授权 · " + automatic : "Automatic learning access · " + automatic}</p>` : "";
  return `<div class="home-wrap">
    ${id ? `<button class="home-link home-back" data-project="">${tr("← Workspace overview")}</button>` : ""}
    <header class="home-hero">
      <div><small>${project ? tr("Project") : new Intl.DateTimeFormat(language(), { weekday: "long", month: "long", day: "numeric" }).format(new Date())}</small>
      <h1>${h(project?.title ?? tr("Your workspace"))}</h1>
      <p>${h(status)}</p>
      <div class="home-actions">
        ${empty ? `<button class="button primary" data-find-sessions>${tr("Find local sessions")}</button>` : catalog ? `<button class="button primary" data-context-tab="history">${tr("Search history")}</button>` : ""}
        ${!empty && ui.snapshot?.modules?.includes("work") ? `<button type="button" class="button secondary" data-shared-results>${tr("Work results")}</button>` : ""}
        ${project ? link("projects", tr("Edit projects")) : `<button class="button secondary" data-new-room>${tr("＋ New room")}</button>`}
      </div></div>
      <img alt="" src="${new URL("./studio.svg", import.meta.url).href}" />
    </header>
    <div class="home-columns"><div>
    ${workSections(board, "home")}
    ${section(
      project ? tr("Linked rooms") : tr("Rooms"),
      list.length
        ? list
            .map((r) => {
              const message = recent.get(r.id);
              const previous = decisionLabel(replyDecision(message?.acceptanceRef));
              const firstLine = message?.text.trim().split(/\r?\n/, 1)[0]?.replace(/^#{1,6}\s+/, "");
              return `<button class="home-source" data-room="${h(r.id)}">
        <span class="home-tile">${h([...r.name][0] ?? "R")}</span>
        <span class="home-title"><strong>${h(r.name)}</strong><small>${h(previous || firstLine || plural(r.members.length, "member"))}</small></span>
        <small>${r.paused ? tr("Paused") : message ? timeLabel(message.at) : tr("Open")}</small>
      </button>`;
            })
            .join("")
        : `<p>${project ? tr("No room linked. Session membership does not add a room.") : tr("Create a room to bring sessions together.")}</p>`,
    )}
    ${project && decisions.length ? section(tr("Approved project memory"), decisions.map((v) => `<details data-project-memory="${h(v.id)}"><summary data-version-topic></summary><p data-version-content></p></details>`).join(""), link("learning", tr("Manage"))) : ""}
    ${workSections(board, "previous")}
    </div><aside>
    ${
      !project && catalog
        ? section(
            tr("Projects"),
            projects.length
              ? projects
                  .map(
                    (p) => {
                      const nyCount = ui.needsYou?.byProject?.[p.id] ?? 0;
                      const nyTag = nyCount
                        ? `<span class="ny-project-badge" data-project-needs-you="${h(p.id)}">${nyCount}</span>`
                        : "";
                      return `<button class="home-source" data-project="${h(p.id)}">
       <span class="home-folder" aria-hidden="true"></span><span class="home-title"><strong>${h(p.title)}</strong><small>${plural(p.sources.length, "source")}</small></span>${nyTag}<span aria-hidden="true">›</span></button>`;
                    },
                  )
                  .join("")
              : `<p>${tr("Group related sessions and rooms. Access stays separate.")}</p>`,
            link("projects", projects.length ? tr("Manage") : tr("Create project")),
          )
        : ""
    }
    ${section(
      project ? tr("Linked sessions") : tr("Sessions"),
      connected.length
        ? connected
            .map((s) => {
              const src = sources.find((x) => x.id === s.id);
              const index = src?.index;
              const coverage = index
                ? `${statusLabel(index.state)} · ${plural(index.count, "record")}${index.gaps ? " · " + plural(index.gaps, "gap") : ""}`
                : s.demo
                  ? tr("Demo")
                  : !s.enabled
                    ? tr("Muted")
                    : s.writable
                      ? tr("Available")
                      : tr("Read only");
              const agentPart = s.boundAgent ? ` · ${s.boundAgent.name} v${s.boundAgent.revision}` : "";
              return `<button class="home-source" data-session="${h(s.id)}"><i class="home-avatar" style="--agent-color:${s.color}" aria-hidden="true"></i>
      <span class="home-title"><strong>${h(s.name)}</strong><small>${h(s.provider)} · ${h(coverage)}${h(agentPart)}</small></span></button>`;
            })
            .join("")
        : `<p>${tr("No sessions here yet.")}</p>`,
      !project ? `<button class="home-link" data-find-sessions>${tr("Find sessions ↗")}</button>` : "",
    )}
    ${catalog ? section(tr("Handoffs"), `<p>${handoffs.length ? plural(handoffs.length, "active or offered handoff") + (language() === "zh-CN" ? "。" : ".") : tr("No active handoffs.")} ${tr("Sharing history requires a separate grant.")}</p>${learningAccess}`, link("grants", tr("Review"))) : ""}
    ${ui.snapshot?.modules?.includes("learning") ? section(tr("Learning"), `<p>${tr("Review memories, Skills and team decisions.")}</p>`, link("learning", tr("Open"))) : ""}
    </aside></div>
  </div>`;
}
let loading = false,
  stale = false,
  previous = "";
const identity = (el: Element) =>
  JSON.stringify([
    el.tagName,
    ...Array.from(el.attributes, (a) => [a.name, a.value]),
    el.tagName === "SUMMARY" && !el.hasAttribute("data-work-history") ? el.textContent : null,
  ]);

const workspaceSectionMarkup = new WeakMap<HTMLElement, string>();

/** Keyed reconciliation of `.home-wrap` sections so live refreshes preserve scrollTop,
 * text selection, open `<details>`, and keyboard focus (`UX-PRE-02`, zero coarse `root.innerHTML`,
 * zero sensitive markup stored on DOM `dataset.*` attributes per `dom-hygiene`). */
function reconcileWorkspaceDom(root: HTMLElement, pageHtml: string) {
  const savedScroll = root.scrollTop;
  const tpl = document.createElement("template");
  tpl.innerHTML = pageHtml;
  const nextWrap = tpl.content.firstElementChild as HTMLElement | null;
  const curWrap = root.firstElementChild as HTMLElement | null;
  if (!nextWrap || !curWrap || !curWrap.classList.contains("home-wrap") || !nextWrap.classList.contains("home-wrap")) {
    root.replaceChildren(...(nextWrap ? [nextWrap] : []));
    root.scrollTop = savedScroll;
    return;
  }
  const nextCols = nextWrap.querySelector<HTMLElement>(":scope > .home-columns");
  const curCols = curWrap.querySelector<HTMLElement>(":scope > .home-columns");
  if (!nextCols || !curCols) {
    root.replaceChildren(nextWrap);
    root.scrollTop = savedScroll;
    return;
  }
  // Reconcile header/back button above `.home-columns`
  const curHero = curWrap.querySelector<HTMLElement>(":scope > .home-hero");
  const nextHero = nextWrap.querySelector<HTMLElement>(":scope > .home-hero");
  if (curHero && nextHero && curHero.innerHTML !== nextHero.innerHTML) {
    curHero.innerHTML = nextHero.innerHTML;
  }
  const curBack = curWrap.querySelector<HTMLElement>(":scope > .home-back");
  const nextBack = nextWrap.querySelector<HTMLElement>(":scope > .home-back");
  if (!curBack && nextBack) curWrap.prepend(nextBack);
  else if (curBack && !nextBack) curBack.remove();
  else if (curBack && nextBack && curBack.outerHTML !== nextBack.outerHTML) curBack.replaceWith(nextBack);

  // Keyed reconciliation of primary column + aside column sections
  const reconcileColumn = (curCol: HTMLElement, nextCol: HTMLElement, prefix: string) => {
    const sections = Array.from(nextCol.children) as HTMLElement[];
    syncKeyedChildren(
      curCol,
      sections.map((sec, idx) => {
        const heading = sec.querySelector(":scope > header > h2")?.textContent?.trim() ?? String(idx);
        const key = `${prefix}:${sec.dataset.workGroup ?? heading}`;
        const nextMarkup = sec.innerHTML;
        const nextAnchor = sec.dataset.anchor ?? "";
        const nextGroup = sec.dataset.workGroup ?? "";
        const nextClass = sec.className;
        return {
          key,
          create: () => {
            const el = sec.cloneNode(true) as HTMLElement;
            workspaceSectionMarkup.set(el, nextMarkup);
            return el;
          },
          update: (node) => {
            const el = node as HTMLElement;
            if (el.className !== nextClass) el.className = nextClass;
            if (nextGroup) el.dataset.workGroup = nextGroup;
            else delete el.dataset.workGroup;
            if (nextAnchor) el.dataset.anchor = nextAnchor;
            else delete el.dataset.anchor;
            if (workspaceSectionMarkup.get(el) === nextMarkup) return;
            // Preserve open <details> state within updated section
            const openSummaries = new Set(
              [...el.querySelectorAll("details[open] > summary")].map(identity),
            );
            workspaceSectionMarkup.set(el, nextMarkup);
            el.innerHTML = nextMarkup;
            for (const summary of el.querySelectorAll<HTMLElement>("details > summary")) {
              if (openSummaries.has(identity(summary)) && summary.parentElement instanceof HTMLDetailsElement) {
                summary.parentElement.open = true;
              }
            }
          },
        };
      }),
    );
  };
  const curLeft = curCols.firstElementChild as HTMLElement | null;
  const nextLeft = nextCols.firstElementChild as HTMLElement | null;
  const curRight = curCols.lastElementChild as HTMLElement | null;
  const nextRight = nextCols.lastElementChild as HTMLElement | null;
  if (curLeft && nextLeft) reconcileColumn(curLeft, nextLeft, "main");
  if (curRight && nextRight && curRight !== curLeft) reconcileColumn(curRight, nextRight, "aside");
  root.scrollTop = savedScroll;
}

let generation = 0;
let pendingPage: HTMLButtonElement | undefined;
export function renderWorkspace(move?: HTMLButtonElement) {
  const root = $("workspaceHome");
  const active = ui.selection.kind === "workspace";
  root.hidden = !active;
  document.querySelector<HTMLElement>(".content-shell")!.hidden = active;
  $("showInspector").hidden = active;
  $("workspaceButton").setAttribute("aria-current", active ? "page" : "false");
  $("projectsNav").hidden = !ui.snapshot?.modules?.includes("context");
  if (!active) {
    generation++;
    pendingPage = undefined;
    previous = "";
    root.replaceChildren();
    delete root.dataset.page;
    return false;
  }
  const key = ui.selection.id;
  $("currentLocation").textContent = key ? tr("Project") : tr("Overview");
  const scope = JSON.stringify([ui.snapshot?.workspaceId, key]);
  if (root.dataset.page !== scope) {
    generation++;
    pendingPage = undefined;
    previous = "";
    root.dataset.page = scope;
    root.scrollTop = 0;
    root.innerHTML = `<p class="home-wrap" role="status">${tr("Loading workspace…")}</p>`;
  }
  if (move) pendingPage = move;
  if (loading) {
    stale = true;
    return true;
  }
  loading = true;
  const change = pendingPage;
  pendingPage = undefined;
  const anchors = workAnchors(root, change);
  const modules = ui.snapshot?.modules ?? [];
  const request = generation;
  const current = () =>
    !root.hidden && ui.connected && request === generation;
  const loadWorkspace = async (): Promise<[Overview | undefined, WorkOverview, Learning | undefined, boolean]> => {
    if (key && modules.includes("context")) {
      const catalog = await api.tool<Overview>("context_overview", {});
      if (!catalog.projects.some((p) => !p.archived && p.id === key)) {
        return [catalog, {}, undefined, true];
      }
      const [board, learning] = await Promise.all([
        modules.includes("work") ? api.tool<WorkOverview>("work_overview", { projectId: key, anchors }) : ({} as WorkOverview),
        modules.includes("learning") ? api.tool<Learning>("learning_overview", {}) : undefined,
      ]);
      return [catalog, board, learning, false];
    }
    const [catalog, board] = await Promise.all([
      modules.includes("context") ? api.tool<Overview>("context_overview", {}) : undefined,
      modules.includes("work") ? api.tool<WorkOverview>("work_overview", { projectId: key || undefined, anchors }) : ({} as WorkOverview),
    ]);
    return [catalog, board, undefined, Boolean(key)];
  };
  void loadWorkspace()
    .then(([catalog, board, learning, invalidProject]) => {
      if (!current() || pendingPage) return;
      if (invalidProject) {
        // Fail-closed scrub of invalid/revoked ?project= deep link (`D2V2-05`).
        ui.selection = { kind: "workspace", id: "" };
        syncUrlFromState("replace", { force: true });
        toast(
          language() === "zh-CN"
            ? "该项目已不可访问，已返回工作空间概览。"
            : "That project is no longer available. Returned to workspace overview.",
          "error",
        );
        previous = "";
        stale = true;
        return;
      }
      const page = draw(catalog, board, learning);
      if (page === previous) return;
      const focus = document.activeElement;
      const before = focus && root.contains(focus) ? identity(focus) : null;
      const expanded = new Set([...root.querySelectorAll("details[open] > summary")].map(identity));
      previous = page;
      reconcileWorkspaceDom(root, page);
      if (learning) {
        const versions = new Map(learning.versions.map(v => [v.id, v]));
        for (const node of root.querySelectorAll<HTMLElement>("[data-project-memory]")) {
          const v = versions.get(node.dataset.projectMemory!);
          if (v) setVersionText(node, v.topic ?? "", v.content);
        }
      }
      for (const el of root.querySelectorAll<HTMLElement>("button,summary")) {
        const key = identity(el);
        if (expanded.has(key) && el.parentElement instanceof HTMLDetailsElement) el.parentElement.open = true;
        if (key === before && document.activeElement !== el) el.focus({ preventScroll: true });
      }
      if (change && change === focus) focusWorkPage(root, change.dataset.workPage!);
    })
    .catch((error) => {
      if (!current() || pendingPage) return;
      previous = "";
      if (key && error instanceof Error && error.message === "project_unavailable") {
        ui.selection = { kind: "workspace", id: "" };
        syncUrlFromState("replace", { force: true });
        toast(
          language() === "zh-CN"
            ? "该项目已不可访问，已返回工作空间概览。"
            : "That project is no longer available. Returned to workspace overview.",
          "error",
        );
        stale = true;
        return;
      }
      root.innerHTML =
        `<div class="home-wrap"><p role="alert">${tr("The workspace could not be refreshed.")}</p><button class="button secondary" data-refresh-home>${tr("Try again")}</button></div>`;
    })
    .finally(() => {
      loading = false;
      if (stale) {
        stale = false;
        if (!root.hidden) renderWorkspace();
      }
    });
  return true;
}
