import { HistorySearch, searchTerms } from "./history-search.js";
import { appendOriginal } from "./original-text.js";
import { bi, labels, language, tr } from "./locale.js";
import { bindAccessHistory } from "./access-history.js";
import { watchGrants } from "./context-grants.js";
import { button, contextError, contextViews, statusLabel } from "./context-views.js";
import type { Entry, Overview, Preview, Selection } from "./context-model.js";
import { warning } from "./acceptance.js";
import "./context.css";
import { confirmAction } from "./confirm-dialog.js";
import { syncUrlFromState } from "./router.js";
import { wakeCanvas } from "./canvas.js";
import { $, ui, type ContextTab } from "./state.js";
import { api } from "./api.js";
import { escapeHtml as h, plural, toast } from "./format.js";
import { refresh } from "./data.js";

const tools = labels({
  history: "History",
  grants: "Handoffs",
  projects: "Projects",
  pair: "Pair a reader",
  learning: "Learning",
  agents: "Agents",
  plugins: "Plugins",
});
export type Tab = ContextTab;

export type ContextController = {
  open: (next?: Tab, projectId?: string, opts?: { pushUrl?: boolean }) => void;
  close: (opts?: { restorePrevious?: boolean; pushUrl?: boolean }) => void;
  isOpen: () => boolean;
  reRenderOnLanguageChange: () => void;
};

export function bindContext(
  openWork: (roomId: string, workId: string) => void,
  onVisibilityChange: () => void,
): ContextController {
  const view = $("contextView"),
    body = $("contextBody"),
    error = $("contextError");
  const refreshHistory = bindAccessHistory(body, openWork);
  const isOpen = () => ui.selection.kind === "context" && !view.hidden;
  let prevSelection: { kind: "room" | "session" | "workspace"; id: string } = { kind: "workspace", id: "" };
  let actor = "";
  let tab: Tab = "history",
    project = "",
    source = "",
    terms = { query: "", substring: false },
    busy = false;
  type ScopeChange = { field: "project" | "source"; value: string };
  let pendingScope: ScopeChange | undefined;
  let catalog: Overview;
  const selected = new Map<string, Entry>();
  const entries = new Map<string, Entry>();
  let preview: { form: HTMLFormElement; selection: Selection; preview: string; idempotencyKey: string } | undefined;
  let polling: number | undefined;
  const read = (name: string) => String(new FormData($<HTMLFormElement>("contextForm")).get(name) ?? "").trim();
  const search = new HistorySearch();
  const views = contextViews(() => catalog);
  const { sources, origin } = views;
  let grants: ReturnType<typeof watchGrants> | undefined;
  const chosenSources = () => [...new Set(Array.from(selected.values(), (e) => e.source))];
  const filtered = () =>
    sources().filter((s) => !project || catalog.projects.some((p) => p.id === project && p.sources.includes(s.id)));
  const reload = async (current = () => isOpen()) => {
    const next = await api.tool<Overview>("context_overview", {});
    if (current()) catalog = next;
  };
  const run = async (fn: () => Promise<unknown>) => {
    if (busy) return;
    busy = true;
    body.inert = true;
    body.setAttribute("aria-busy", "true");
    error.textContent = "";
    try {
      await fn();
    } catch (e) {
      if (!isOpen()) return;
      const rawCode = e instanceof Error ? (e as Error & { rawCode?: string }).rawCode : undefined;
      const reason = e instanceof Error ? e.message : tr("Unable to load context");
      if (reason === "stale_cursor" && document.getElementById("contextMore")) {
        $("contextMore").innerHTML = button("searchAgain", tr("Refresh results"));
        error.textContent = tr("The available history changed. Refresh results before continuing.");
        error.scrollIntoView({ block: "nearest" });
        return;
      }
      const message = contextError(reason);
      if (preview && message !== undefined) {
        body.innerHTML = `<div class="work-row">
          ${button("back", tr("Return to history"))}
          ${reason === "preview_changed" ? button("refreshPreview", tr("Review changes"), "", true) : ""}
        </div>`;
      }
      const looksLikeRawCode = !message && !rawCode && /^[a-z][a-z0-9_]{2,}$/.test(reason);
      const displayText = message ?? (looksLikeRawCode
        ? bi(
            "This action could not be completed. Refresh to check the latest permissions and state.",
            "无法完成此操作，请刷新以核对最新权限与状态。",
          )
        : reason);
      const techCode = rawCode ?? (message || looksLikeRawCode ? reason : undefined);
      error.replaceChildren(document.createTextNode(displayText));
      if (techCode) {
        const details = document.createElement("details");
        details.className = "tech-details";
        const sum = document.createElement("summary");
        sum.textContent = tr("Technical details");
        const codeEl = document.createElement("code");
        codeEl.textContent = techCode;
        details.append(sum, codeEl);
        error.append(" ", details);
      }
      if (tab === "projects" && reason === "stale_revision") {
        const again = document.createElement("button");
        again.type = "button";
        again.className = "button secondary";
        again.textContent = language() === "zh-CN" ? "重新载入最新项目" : "Reload latest projects";
        again.onclick = () => void run(() => show("projects"));
        error.append(" ", again);
      }
      error.scrollIntoView({ block: "nearest" });
    } finally {
      busy = false;
      const pending = pendingScope;
      pendingScope = undefined;
      if (pending && isOpen() && tab === "history" && body.querySelector('[name="source"]')) {
        changeScope(pending);
      } else {
        body.inert = false;
        body.removeAttribute("aria-busy");
      }
    }
  };
  // A late filter event may arrive while another read owns the form. Keep
  // only the latest requested scope. Never queue actions that publish data.
  function changeScope(change: ScopeChange) {
    if (busy) pendingScope = change;
    else void run(() => show("history", change.field === "project", change));
  }
  function updateIndex() {
    clearTimeout(polling);
    const section = body.querySelector<HTMLElement>(".context-index");
    const session = catalog.sources.find((s) => s.id === source);
    if (!section || !session || !isOpen()) return;
    section.innerHTML = views.indexStatus(session);
    if (session.index?.state !== "indexing") return;
    const current = source;
    polling = window.setTimeout(async () => {
      if (!section.isConnected || !isOpen() || source !== current) return;
      if (busy) return updateIndex();
      await run(async () => {
        await reload();
        if (!section.isConnected || source !== current) return;
        updateIndex();
        if (catalog.sources.find((s) => s.id === source)?.index?.state !== "indexing") await results();
      });
    }, 750);
  }
  function history() {
    if (project && !catalog.projects.some((p) => p.id === project && !p.archived)) {
      selected.clear();
      source = "";
      project = "";
      ui.contextProject = "";
      syncUrlFromState("replace");
      error.textContent = tr("Project no longer available. Showing all sources.");
    }
    const available = filtered();
    if (!available.some((s) => s.id === source)) source = available.length === 1 ? available[0]!.id : "";
    body.innerHTML = views.historyForm(available, project, source, terms.query, terms.substring);
    updateIndex();
    if ($("contextResults")) selectionCount();
  }
  function selectionCount() {
    const count = chosenSources().length;
    $("selectionCount").textContent = (language() === "zh-CN" ? `已选 ${selected.size} 条` : selected.size + " selected") + (count > 1 ? " · " + plural(count,"source") : "");
    body.querySelector<HTMLButtonElement>('[data-context="clear"]')!.hidden = !selected.size;
    body.querySelector<HTMLButtonElement>('[data-context="share"]')!.disabled = !source && !selected.size;
    const chosen = $<HTMLDetailsElement>("chosenRecords");
    chosen.hidden = !selected.size;
    if (!selected.size) chosen.open = false;
    chosen.querySelector("summary")!.textContent = tr("Review selection") + " (" + selected.size + ")";
    const list = chosen.querySelector("div")!;
    const top = list.scrollTop;
    list.replaceChildren(...Array.from(selected.values(), views.chosenRow));
    list.scrollTop = top;
  }
  async function results(cursor?: string, requested = terms) {
    if (!$("contextResults")) return;
    const response = await search.page(body, { project, source }, () => isOpen() && !pendingScope, requested, cursor);
    if (!response || !isOpen() || pendingScope || !$("contextResults")) return;
    const { page, append } = response;
    terms = response.terms;
    if (!append) {
      entries.clear();
      $("contextResults").innerHTML = "";
      const incomplete = page.coverage.filter(
        (e) => catalog.sources.some((s) => s.id === e.source && s.canIndex) && (e.state !== "complete" || e.gaps),
      );
      $("contextCoverage").innerHTML =
        !source && incomplete.length
          ? `<details class="coverage-notice">
        <summary>${language() === "zh-CN" ? `${incomplete.length} 个来源的历史记录不完整` : `${incomplete.length} ${incomplete.length === 1 ? "source has" : "sources have"} limited history`}</summary>
        <p>${tr("Choose a source to check coverage and index older records.")}</p>
        ${incomplete.map((e) => `<div>${h(origin(e.source))} · ${h(statusLabel(e.state))}</div>`).join("")}</details>`
          : "";
    }
    for (const entry of page.matches) {
      entries.set(entry.ref, entry);
      if (selected.has(entry.ref)) selected.set(entry.ref, entry);
    }
    const list = $("contextResults");
    list.append(...page.matches.map((entry) => views.resultRow(entry, selected.has(entry.ref), terms.query)));
    if (!list.childElementCount)
      list.innerHTML = `<p class="work-empty">${tr("No matching records in the available history.")}</p>`;
    $("contextMore").innerHTML = page.nextCursor ? button("next", tr("More results"), page.nextCursor) : "";
    selectionCount();
  }
  function share() {
    preview = undefined;
    view.scrollTop = 0;
    body.innerHTML = views.handoffForm(selected, source, chosenSources(), !!ui.snapshot?.modules?.includes("learning"));
  }
  async function review() {
    const mode = read("scope");
    const iso = (field: string) => {
      const date = new Date(read(field));
      if (!Number.isFinite(+date)) throw Error(tr("Select a valid time range."));
      return date.toISOString();
    };
    const selection = {
      source: mode === "refs" ? undefined : source,
      recipient: read("recipient"),
      objective: read("objective"),
      projectId: project || undefined,
      oneTime: read("once") === "on",
      allowLearning: read("allowLearning") === "on",
      expiresAt: read("expires") ? iso("expires") : undefined,
      ...(mode === "refs"
        ? { refs: [...selected.keys()] }
        : mode === "time"
          ? { from: iso("from"), until: iso("until") }
          : { all: true, includeFuture: mode === "live" }),
    };
    await showPreview(selection);
  }
  async function showPreview(selection: Selection) {
    const result = await api.tool<Preview>("context_preview", selection);
    if (!isOpen()) return;
    const form = preview?.form ?? $<HTMLFormElement>("contextForm");
    preview = { form, selection, preview: result.preview, idempotencyKey: crypto.randomUUID() };
    const ids = selection.refs ? chosenSources() : [selection.source!];
    body.innerHTML = views.previewMarkup(selection, result, selected, ids);
    $("reviewEntries").append(...result.sample.map(views.entryCopy));
    view.scrollTop = 0;
  }
  async function show(next: Tab, reset = true, change?: ScopeChange, pushUrl = true) {
    clearTimeout(polling);
    grants?.stop();
    grants = undefined;
    ui.followContext = undefined;
    await reload();
    if (!isOpen() || pendingScope) return;
    if (change) {
      terms = searchTerms($<HTMLFormElement>("contextForm"));
      if (change.field === "project") {
        project = change.value;
        ui.contextProject = project;
        source = "";
      } else source = change.value;
    }
    if (reset) {
      selected.clear();
      preview = undefined;
    }
    tab = next;
    ui.contextTab = tab;
    ui.selection = { kind: "context", id: tab };
    ui.contextProject = project;
    $("currentLocation").textContent = `${tr("Context")} · ${tools[tab]}`;
    if (pushUrl) syncUrlFromState("push");
    $("contextTabs").innerHTML = Object.entries(tools)
      .filter(([key]) => key !== "agents" || ui.snapshot?.modules?.includes(key))
      .map(([k, v]) => `<button type="button" data-tab="${k}" aria-pressed="${tab === k}">${v}</button>`)
      .join("");
    if (tab === "history") {
      history();
      await results();
    } else if (tab === "projects") body.innerHTML = views.projects();
    else if (tab === "pair") {
      const readers = await api.readerAccess();
      if (isOpen() && tab === "pair") body.innerHTML = views.pair(readers);
    }
    else if (tab === "plugins") {
      body.innerHTML = views.plugins(ui.snapshot?.modules ?? [], ui.model?.rooms ?? []);
    } else if (tab === "agents") {
      const { renderAgents } = await import("./agents.js");
      if (!isOpen()) return;
      await renderAgents(
        body,
        catalog,
        actor,
        run,
        async (id) => {
          actor = id;
          await show("agents", true, undefined, false);
        },
        () => show("history"),
        () => show("learning"),
      );
    } else if (tab === "learning") {
      const learning = await import("./learning.js");
      if (!isOpen()) return;
      await learning.renderLearning(body, catalog, run, () => show("learning", true, undefined, false), openWork);
    } else grants = watchGrants({ body, error, isOpen, currentCatalog: () => catalog, reload, origin, refreshHistory });
    view.scrollTop = 0;
  }
  const teardown = () => {
    pendingScope = undefined;
    clearTimeout(polling);
    terms.substring = false;
    grants?.stop();
    grants = undefined;
    ui.followContext = undefined;
    body.innerHTML = "";
    error.textContent = "";
    entries.clear();
    preview = undefined;
    selected.clear();
  };
  const close = (opts: { restorePrevious?: boolean; pushUrl?: boolean } = {}) => {
    const wasOpen = !view.hidden;
    const hadState =
      wasOpen ||
      body.childElementCount > 0 ||
      Boolean(error.textContent) ||
      Boolean(ui.followContext) ||
      Boolean(grants) ||
      entries.size > 0 ||
      selected.size > 0 ||
      Boolean(preview);
    if (hadState) teardown();
    view.hidden = true;
    if (opts.restorePrevious && ui.selection.kind === "context") {
      ui.selection =
        prevSelection.kind === "workspace"
          ? { ...prevSelection }
          : prevSelection.kind === "session" && ui.model?.sessions.some((s) => s.id === prevSelection.id)
            ? { ...prevSelection }
            : prevSelection.kind === "room" && ui.model?.rooms.some((r) => r.id === prevSelection.id)
              ? { ...prevSelection }
              : ui.roomId && ui.model?.rooms.some((r) => r.id === ui.roomId)
                ? { kind: "room", id: ui.roomId }
                : { kind: "workspace", id: "" };
      if (ui.selection.kind === "room") ui.roomId = ui.selection.id;
      onVisibilityChange();
      if (opts.pushUrl !== false) syncUrlFromState("push");
    } else if (wasOpen) {
      wakeCanvas();
    }
  };
  const open = (next: Tab = "history", projectId?: string, opts: { pushUrl?: boolean } = {}) => {
    if (busy) return;
    if (ui.selection.kind === "room" || ui.selection.kind === "session" || ui.selection.kind === "workspace") {
      prevSelection = { kind: ui.selection.kind, id: ui.selection.id };
    }
    if (projectId !== undefined) {
      project = projectId;
      source = "";
      terms = { query: "", substring: false };
    }
    tab = next;
    ui.contextTab = next;
    ui.contextProject = project;
    ui.selection = { kind: "context", id: next };
    $("workspaceHome").hidden = true;
    $("contentShell").hidden = true;
    $("inspector").classList.remove("open");
    view.hidden = false;
    wakeCanvas();
    if (opts.pushUrl !== false) syncUrlFromState("push");
    onVisibilityChange();
    view.focus({ preventScroll: true });
    void run(() => show(next, true, undefined, false));
  };
  $("openContext").onclick = () => open(ui.contextTab || "history");
  $("closeContext").onclick = () => close({ restorePrevious: true, pushUrl: true });
  view.oninput = (event) => {
    const t = event.target as HTMLInputElement;
    if (tab === "history" && t.name === "query" && !t.value) {
      // Keep the current page's query and mode until the next search.
      t.form!.querySelector<HTMLInputElement>("[name=substring]")!.checked = false;
    }
  };
  view.onchange = (event) => {
    if (tab === "learning" || tab === "agents") return;
    const t = event.target as HTMLInputElement;
    if (t.dataset.ref) {
      if (t.checked && selected.size >= 128) {
        t.checked = false;
        toast(tr("Select up to 128 records."));
        return;
      }
      if (t.checked) selected.set(t.dataset.ref, entries.get(t.dataset.ref)!);
      else selected.delete(t.dataset.ref);
      selectionCount();
    } else if (t.name === "substring") {
      if (read("query")) t.form!.requestSubmit();
    } else if (t.name === "project" || t.name === "source") {
      const change = { field: t.name, value: t.value } satisfies ScopeChange;
      // The current list and handoff still belong to the old catalog until
      // its replacement is available. A failed reload leaves them together.
      t.value = t.name === "project" ? project : source;
      changeScope(change);
    } else if (t.name === "scope") {
      $("window").hidden = t.value !== "time";
      const once = $<HTMLFormElement>("contextForm").querySelector<HTMLInputElement>("[name=once]")!;
      once.disabled = t.value === "live";
      once.checked = !once.disabled;
    } else if (t.name === "recipient" && tab === "pair") $("readerLabel").hidden = !!t.value;
    if (tab === "history" && document.getElementById("learnConsent")) {
      const consent = $("learnConsent");
      consent.hidden =
        read("once") === "on" ||
        read("scope") !== "refs" ||
        catalog.sources.some((s) => s.id === read("recipient") && s.provider === "reader");
      if (consent.hidden) consent.querySelector("input")!.checked = false;
    }
  };
  view.onsubmit = (event) => {
    event.preventDefault();
    const form = event.target as HTMLFormElement;
    const trigger = (event.submitter as HTMLElement | null) ?? form.querySelector<HTMLElement>('button[type="submit"]');
    if (tab === "history" && !form.dataset.share) {
      const requested = searchTerms(form);
      if (!search.submit(requested)) void run(() => results(undefined, requested));
      return;
    }
    void run(async () => {
      if (tab === "history") return review();
      if (tab === "pair") {
        const code = read("code");
        const s = catalog.sources.find((x) => x.id === read("recipient"));
        if (!s && !read("name")) throw Error(tr("Name the new reader first."));
        await api.confirmReader(code, s ? { sessionId: s.id, epoch: s.epoch } : { name: read("name") });
        if (!s) await refresh();
        await show("grants");
        toast(tr("Confirmed. Call keelbay_pair again in the new app."));
      }
      if (tab === "projects") {
        if (form.dataset.trustProject) {
          const projectId = form.dataset.trustProject;
          const proj = catalog.projects.find((p) => p.id === projectId);
          if (!proj) throw Error("unavailable");
          const fd = new FormData(form);
          const allowedSources = fd.getAll("allowedSources").map(String);
          const targetSessions = fd.getAll("targetSessions").map(String);
          if (!allowedSources.length) {
            throw Error(bi("Select at least one allowed project source.", "请至少选择一个允许共享的项目来源。"));
          }
          if (!targetSessions.length) {
            throw Error(bi("Select at least one target local session.", "请至少选择一个目标本地会话。"));
          }
          const excludedSources = proj.sources.filter((s) => !allowedSources.includes(s));
          const ttlHours = Math.max(1, Math.min(24 * 30, Number(fd.get("ttlHours") ?? 24) || 24));
          const expiresAt = new Date(Date.now() + ttlHours * 3600_000).toISOString();
          const objective = String(fd.get("objective") ?? "").trim() || undefined;
          if (
            !(await confirmAction({
              title: bi("Confirm project trust policy", "确认保存项目信任策略"),
              message:
                language() === "zh-CN"
                  ? `将为 ${targetSessions.length} 个本地会话授予「${proj.title}」中 ${allowedSources.length} 个来源的限时只读权限（有效期 ${ttlHours} 小时）。如果包含个人协同空间且目标会话不在该房内，房间将自动降级为共享边界。`
                  : `Grant ${targetSessions.length} local session(s) time-bounded read access to ${allowedSources.length} source(s) in “${proj.title}” for ${ttlHours} hour(s)? Any personal-team room shared outside its members will atomically downgrade to Shared boundary.`,
              trigger,
            }))
          )
            return;
          await api.setProjectTrustPolicy(projectId, {
            expectedRevision: proj.trustPolicy?.revision ?? 0,
            allowedSources,
            excludedSources,
            targetSessions,
            expiresAt,
            ...(objective ? { objective } : {}),
          });
          await show("projects", true, undefined, false);
          toast(bi("Project trust policy saved", "项目信任策略已保存"));
          return;
        }
        const previous = catalog.projects.find((p) => p.id === form.dataset.edit);
        const sources = new FormData(form).getAll("sources");
        const name = read("title").normalize("NFKC").toLowerCase();
        if (!name) throw Error(language() === "zh-CN" ? "请输入项目名称。" : "Enter a project name.");
        if (
          catalog.projects.some(
            (p) => !p.archived && p.id !== previous?.id && p.title.normalize("NFKC").toLowerCase() === name,
          ) &&
          !(await confirmAction({
            title: language() === "zh-CN" ? "确认项目名称" : "Confirm project name",
            message:
              language() === "zh-CN"
                ? "已有同名项目，仍要使用这个名称吗？"
                : "Another project has this name. Use it anyway?",
            trigger,
          }))
        )
          return;
        const removed = previous?.sources.filter((id) => !sources.includes(id)) ?? [];
        if (
          removed.length &&
          !(await confirmAction({
            title: language() === "zh-CN" ? "移除项目来源" : "Remove project sources",
            message: views.removeSources(removed),
            danger: true,
            trigger,
          }))
        )
          return;
        await api.tool("project_set", {
          projectId: previous?.id,
          expectedRevision: previous?.revision,
          title: read("title"),
          sources,
        });
        await show("projects", true, undefined, false);
      }
    });
  };
  view.onclick = (event) => {
    const t = (event.target as HTMLElement).closest<HTMLButtonElement>("button");
    if (!t) return;
    const op = t.dataset.context;
    if (t.dataset.tab) return void run(() => show(t.dataset.tab as Tab));
    if (!op) return;
    void run(async () => {
      if (op === "next") return results(t.value);
      if (op === "searchAgain") return results();
      if (op === "refreshPreview" && preview) return showPreview(preview.selection);
      if (op === "back") {
        preview = undefined;
        return show("history", false, undefined, false);
      }
      if (op === "clear" || op === "removeRecord") {
        if (op === "clear") selected.clear();
        else selected.delete(t.value);
        for (const el of body.querySelectorAll<HTMLInputElement>("input[data-ref]"))
          el.checked = selected.has(el.dataset.ref!);
        selectionCount();
        return;
      }
      if (op === "editShare" && preview) {
        body.replaceChildren(preview.form);
        preview = undefined;
        view.scrollTop = 0;
        return;
      }
      if (op === "share") return share();
      if (op === "follow") {
        const index = catalog.sources.find((s) => s.id === source)?.index;
        if (!index) return;
        await api.tool("history_index", {
          source,
          action: index.state === "paused" ? "pause" : "refresh",
          follow: !index.follow,
        });
        return show("history", false, undefined, false);
      }
      if (op === "index") {
        if (
          t.value === "remove" &&
          !(await confirmAction({
            title: language() === "zh-CN" ? "移除本地历史索引" : "Remove local history index",
            message: tr("Remove the local history index? This invalidates its shared selections."),
            danger: true,
            trigger: t,
          }))
        )
          return;
        await api.tool("history_index", { source, action: t.value });
        return show("history", true, undefined, false);
      }
      if (op === "read") {
        const entry = await api.tool<Entry>("read", { ref: t.value, offset: Number(t.dataset.offset ?? 0) });
        if (!isOpen() || !t.isConnected) return;
        const container = t.closest(".context-entry")!;
        const copy = container.querySelector(".context-copy")!;
        const text = copy.querySelector(":scope > span")!;
        if (!t.dataset.offset) text.replaceChildren();
        copy.querySelector("[data-validity]")?.remove();
        text.insertAdjacentHTML("beforebegin", warning(entry.relatedAcceptance));
        appendOriginal(text, entry.text);
        const match = entries.get(t.value);
        if (match) {
          match.relatedAcceptance = entry.relatedAcceptance;
          if (selected.has(t.value)) selectionCount();
        }
        if (entry.nextOffset) {
          t.dataset.offset = String(entry.nextOffset);
          t.textContent = tr("Read more");
        } else t.remove();
      }
      if (op === "morePreview" && preview) {
        const next = await api.tool<Preview>("context_preview", {
          ...preview.selection,
          offset: Number(t.value),
          expectedPreview: preview.preview,
        });
        if (!isOpen() || !t.isConnected) return;
        $("reviewEntries").append(...next.sample.map(views.entryCopy));
        if (next.nextOffset) t.value = String(next.nextOffset);
        else t.remove();
      }
      if (op === "export" && preview) {
        if (
          !(await confirmAction({
            title: language() === "zh-CN" ? "本地导出摘录" : "Save local excerpts",
            message: tr("Save only the excerpts shown here? This local copy cannot be revoked. No access will be granted."),
            trigger: t,
          }))
        )
          return;
        const data = await api.tool("context_export", { selection: preview.selection, preview: preview.preview });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
        a.download = "keelbay-excerpts.json";
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        toast(tr("Excerpts saved locally. Nothing sent."));
      }
      if (op === "publish" && preview) {
        const { selection, preview: stamp, idempotencyKey } = preview;
        await api.tool("context_grant", { selection, preview: stamp, idempotencyKey });
        await show("grants");
      }
      if (op === "revoke") {
        const summary = t.closest(".work-step")?.querySelector<HTMLElement>(".access-history > summary");
        await api.tool("context_revoke", { grantId: t.value });
        await grants?.refresh();
        // The action button has been removed. Return to the same grant
        // once the command wrapper restores keyboard interaction.
        requestAnimationFrame(() => {
          if (isOpen() && summary?.isConnected) summary.focus({ preventScroll: true });
        });
      }
      if (op === "edit") body.innerHTML = views.projects(catalog.projects.find((p) => p.id === t.value));
      if (op === "trust-policy") body.innerHTML = views.projects(undefined, t.value);
      if (op === "cancel-trust-policy") body.innerHTML = views.projects();
      if (op === "revoke-trust-policy") {
        const p = catalog.projects.find((x) => x.id === t.value);
        if (!p) return;
        if (
          !(await confirmAction({
            title: bi("Revoke project trust policy", "撤销项目信任策略"),
            message:
              language() === "zh-CN"
                ? `立即撤销「${p.title}」的信任策略及全部关联只读授权？`
                : `Immediately revoke the trust policy and all associated read grants for “${p.title}”?`,
            danger: true,
            trigger: t,
          }))
        )
          return;
        await api.revokeProjectTrustPolicy(p.id);
        await show("projects", true, undefined, false);
        toast(bi("Project trust policy revoked", "项目信任策略已撤销"));
        return;
      }
      if (op === "archive") {
        const p = catalog.projects.find((p) => p.id === t.value)!;
        if (
          !(await confirmAction({
            title: language() === "zh-CN" ? "归档项目" : "Archive project",
            message: tr("Archive this project and revoke grants scoped to it?"),
            danger: true,
            trigger: t,
          }))
        )
          return;
        await api.tool("project_set", {
          projectId: p.id,
          expectedRevision: p.revision,
          title: p.title,
          sources: p.sources,
          archived: true,
        });
        if (project === p.id) {
          project = "";
          ui.contextProject = "";
        }
        await show("projects", true, undefined, false);
      }
      if (op === "disconnect") {
        await api.disconnectReader(t.value);
        await show("pair", true, undefined, false);
        toast(tr("Reader access ended"));
      }
      if (op === "open-pair-tab") {
        return show("pair", true, undefined, true);
      }
    });
  };
  return {
    open,
    close,
    isOpen,
    reRenderOnLanguageChange: () => {
      if (isOpen()) void run(() => show(tab, false, undefined, false));
    },
  };
}
