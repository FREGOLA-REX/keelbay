import { language, tr } from "./locale.js";
import { bindAccessHistory } from "./access-history.js";
import { api } from "./api.js";
import { scheduleRefresh } from "./data.js";
import { card, type Result } from "./result-card.js";
import { $, model, ui } from "./state.js";
import "./result-catalog.css";

type Coverage = { checked: number; unsupported: number; unavailable: number };
type Page = {
  project?: string;
  results: Result[];
  nextBeforeReleaseId: string | null;
  nextCursor?: string | null;
  coverage?: Coverage;
};

const emptyCounts = (): Coverage => ({ checked: 0, unsupported: 0, unavailable: 0 });

type Collection = "shared" | "accepted" | "delivered";
type ResultScope = { projectId?: string; roomId?: never } | { roomId: string; projectId?: never };

function describe(count: number, collection: Collection, project: boolean, coverage?: Coverage, more = false) {
  const zh = language() === "zh-CN";
  const shared = collection === "shared";
  const label = shared
    ? (zh ? "份共享成果" : "share")
    : collection === "delivered"
      ? (zh ? "份已交付成果" : "delivered output")
      : (zh ? "份已验收交付" : "accepted output");
  const total = zh ? `${more ? "已显示 " : ""}${count} ${label}` : `${count} ${label}${count === 1 ? "" : "s"}${more ? " shown" : ""}`;
  return [
    total,
    coverage && (zh ? `已查 ${coverage.checked} 份` : `Checked: ${coverage.checked}`),
    coverage?.unsupported && (zh ? `不支持 ${coverage.unsupported} 份` : `Unsupported: ${coverage.unsupported}`),
    coverage?.unavailable && (zh ? `不可用 ${coverage.unavailable} 份` : `Unavailable: ${coverage.unavailable}`),
    project && shared && (zh ? "来自或发往关联房间" : "To or from linked rooms"),
  ].filter(Boolean).join(" · ");
}

export function bindResults(openWork: (roomId: string, workId: string) => void) {
  const dialog = $<HTMLDialogElement>("resultCatalog");
  const form = $<HTMLFormElement>("resultSearch");
  const cards = $("resultCards"), notice = $("resultNotice"), scope = $("resultScope");
  const more = $<HTMLButtonElement>("nextResults");
  const input = form.querySelector("input")!;
  const status = form.querySelector("select")!;
  const mode = $("resultContent"), partial = $("resultPartial");
  const collections = $("resultCollection").querySelectorAll<HTMLButtonElement>("button");
  let source: ResultScope = {};
  let collection: Collection = "shared", content = false;
  let filter: { query?: string; status?: string; substring?: boolean } = {};
  let cursor: string | null = null;
  let coverage = emptyCounts();
  let request: AbortController | undefined;
  bindAccessHistory(cards, openWork);

  function controls() {
    const shared = collection === "shared";
    for (const button of collections)
      button.setAttribute("aria-pressed", String(button.dataset.collection === collection));
    mode.setAttribute("aria-pressed", String(content));
    partial.hidden = !content;
    status.closest("label")!.hidden = !shared;
    form.classList.toggle("accepted", !shared);
    for (const option of status.options)
      option.disabled = content && ["unavailable", "withdrawn"].includes(option.value);
    if (status.selectedOptions[0]?.disabled) status.value = "";
    input.placeholder = content ? tr("Find a phrase in the original") : tr("Work, result or room");
    $("resultHint").textContent = shared
      ? tr("One entry per share. Only available versions can be searched by content.")
      : collection === "delivered"
        ? tr("Current auto-delivered outputs that have not been formally accepted yet.")
        : tr("Current accepted outputs, including items you have not shared.");
  }

  function empty() {
    const filtered = filter.query || filter.status;
    const heading = filtered
      ? tr("No matches")
      : collection === "shared"
        ? tr("No results shared yet")
        : collection === "delivered"
          ? tr("No delivered work yet")
          : tr("No work accepted yet");
    const suggestion = filtered
      ? tr("Try a different search or status.")
      : collection === "shared"
        ? tr("Open accepted work and choose Share results to make a version available to selected members.")
        : collection === "delivered"
          ? tr("Auto-delivered outputs will appear here.")
          : tr("Accepted outputs will appear here.");
    cards.innerHTML = `<div class="work-empty"><strong>${heading}</strong><p>${suggestion}</p></div>`;
  }

  async function load(append = false, fallback: Collection[] = [], initial?: Collection): Promise<void> {
    request?.abort();
    request = new AbortController();
    const { signal } = request;
    const shared = collection === "shared";
    if (!append) {
      filter = {
        query: input.value.trim() || undefined,
        status: shared ? status.value || undefined : undefined,
        substring: content && partial.getAttribute("aria-pressed") === "true",
      };
      cursor = null;
      coverage = emptyCounts();
      cards.replaceChildren();
      dialog.scrollTop = 0;
    }
    more.hidden = true;
    notice.classList.remove("result-changed");
    if (content && !filter.query) {
      notice.textContent = tr("Enter text to search the originals.");
      input.focus();
      return;
    }
    notice.textContent = tr("Checking access…");
    const before = cards.childElementCount;
    try {
      do {
        const page = await api.tool<Page>("work_results", {
          ...filter, ...source, collection, field: content ? "content" : "metadata",
          [shared && !content ? "beforeReleaseId" : "cursor"]: cursor ?? undefined,
        }, signal);
        if (signal.aborted || !dialog.open) return;
        if (page.project) scope.textContent = page.project;
        if (page.coverage) {
          coverage.checked += page.coverage.checked;
          coverage.unsupported += page.coverage.unsupported;
          coverage.unavailable += page.coverage.unavailable;
        }
        cursor = page.nextCursor ?? page.nextBeforeReleaseId;
        cards.append(...page.results.map(card));
        notice.textContent = describe(cards.childElementCount, collection, !!source.projectId, content ? coverage : undefined, !!cursor);
        // An empty, bounded scan window may precede the first actual hit.
        if (page.results.length) break;
      } while (cursor);
      more.hidden = !cursor;
      if (!cards.childElementCount && fallback.length && !filter.query && !filter.status && !content) {
        const original = collection;
        collection = fallback.shift()!;
        controls();
        return load(false, fallback, initial ?? original);
      }
      if (!cards.childElementCount && !filter.query && !filter.status && !content && initial) {
        collection = initial;
        controls();
        notice.textContent = describe(0, collection, !!source.projectId);
      }
      if (!cards.childElementCount) empty();
      else scheduleRefresh();
      if (append) cards.children[before]?.querySelector("button")?.focus();
    } catch (error) {
      if (signal.aborted || !dialog.open) return;
      cards.replaceChildren();
      notice.textContent = error instanceof Error && error.message === "project_unavailable"
        ? tr("This project is unavailable. Return to the workspace.")
        : error instanceof Error && error.message === "stale_cursor"
          ? tr("A result changed. Refresh to check the current versions.")
          : tr("Results could not be loaded. Refresh to check access.");
    }
  }
  form.onsubmit = event => {
    event.preventDefault();
    void load();
  };
  status.onchange = () => void load();
  for (const button of collections) button.onclick = () => {
    const next = button.dataset.collection;
    collection = next === "accepted" || next === "delivered" ? next : "shared";
    controls();
    void load();
  };
  mode.onclick = () => {
    content = !content;
    controls();
    void load();
  };
  partial.onclick = () => {
    partial.setAttribute("aria-pressed", String(partial.getAttribute("aria-pressed") !== "true"));
    void load();
  };
  $("refreshResults").onclick = () => void load();
  more.onclick = () => void load(true);
  $("closeResults").onclick = () => dialog.close();
  dialog.onclose = () => {
    if (dialog.open) return;
    request?.abort();
    cards.replaceChildren();
    form.reset();
  };
  return (target: ResultScope) => {
    if (!ui.snapshot?.modules?.includes("work")) return;
    if (target.roomId !== undefined) {
      const current = model().rooms.find(room => room.id === target.roomId);
      if (!current) return;
      scope.textContent = tr("Room") + " · " + current.name;
      collection = "delivered";
    } else {
      scope.textContent = target.projectId ? tr("Project") : tr("Workspace");
      collection = "shared";
    }
    source = target;
    dialog.dataset.projectId = source.projectId ?? "";
    content = false;
    partial.setAttribute("aria-pressed", "false");
    form.reset();
    controls();
    dialog.showModal();
    // Respect the room and workspace entry points, but avoid opening an
    // empty default collection when this scope already has results.
    void load(false, source.roomId ? ["accepted", "shared"] : ["delivered", "accepted"]);
  };
}
