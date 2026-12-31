import { fileNameKey } from "@keelbay/core";
import type { Artifact } from "@keelbay/core";
import { artifactMarkup } from "./chat.js";
import { isImeComposing } from "./dom-utils.js";
import { setHtml } from "./format.js";
import { tr } from "./locale.js";
import { model, sharedFiles, ui } from "./state.js";
import "./shared-files.css";

const PAGE_SIZE = 12;

const filters = [
  { key: "all", label: "All" },
  { key: "mine", label: "My uploads" },
  { key: "members", label: "Member uploads" },
] as const;
type Origin = typeof filters[number]["key"];
const originOf = (file: Artifact) => file.createdBy === "user" ? "mine" : "members";

function groupFiles(files: Artifact[], origin: Origin) {
  // Only exact names share a version history. Normalize for filtering alone.
  const groups = new Map<string, { latest: Artifact; versions: number; search: string }>();
  for (const file of files) {
    // A later version uploaded by someone else must not hide my upload.
    if (origin !== "all" && originOf(file) !== origin) continue;
    const group = groups.get(file.originalName);
    if (!group) groups.set(file.originalName, { latest: file, versions: 1, search: fileNameKey(file.originalName) });
    else {
      group.versions++;
      if (file.version > group.latest.version) group.latest = file;
    }
  }
  // For equal timestamps keep the most recently registered file first.
  return [...groups.values()].sort((a, b) => b.latest.createdAt.localeCompare(a.latest.createdAt));
}

/** Owned by the current room inspector. Keep search, selection and paging
 * alive when a conversation, seat count or room policy changes. */
export function mountSharedFiles(root: HTMLElement, roomId: string) {
  root.className = "inspector-section shared-files";
  root.innerHTML = `<div class="file-heading">
      <h3><span></span> <span class="muted" role="status"></span></h3>
      <button type="button" class="text-button" data-room-results></button>
    </div>
    <div class="file-origins" role="group"></div>
    <input type="search" autocomplete="off" spellcheck="false">
    <div class="file-pages"><button type="button" aria-label="${tr("Previous page")}">‹</button>
      <label><input type="text" inputmode="numeric" autocomplete="off"> <span></span></label>
      <button type="button" aria-label="${tr("Next page")}">›</button></div>
    <div class="shared-rows"></div>`;
  const heading = root.querySelector("h3 span")!;
  const count = root.querySelector(".muted")!;
  const results = root.querySelector<HTMLButtonElement>("[data-room-results]")!;
  const origins = root.querySelector<HTMLElement>(".file-origins")!;
  const search = root.querySelector<HTMLInputElement>('[type="search"]')!;
  const pages = root.querySelector<HTMLElement>(".file-pages")!;
  const jump = pages.querySelector("input")!;
  const total = pages.querySelector("span")!;
  const prev = pages.querySelector<HTMLButtonElement>("button:first-child")!;
  const next = pages.querySelector<HTMLButtonElement>("button:last-child")!;
  const rows = root.querySelector<HTMLElement>(".shared-rows")!;
  let catalog: Artifact[] | undefined;
  let groups: ReturnType<typeof groupFiles> = [];
  let origin: Origin = "all";
  let page = 1;

  function regroup() {
    const files = sharedFiles(roomId).reverse();
    const first = files[0] && originOf(files[0]);
    origins.hidden = !files.some(file => originOf(file) !== first);
    if (origins.hidden) origin = "all";
    groups = groupFiles(files, origin);
    // Keep the search box and any text in place when a filter narrows a
    // multi-page room to a single page.
    const names = origin === "all" ? groups.length : new Set(files.map(file => file.originalName)).size;
    search.hidden = names <= PAGE_SIZE && !search.value;
    for (const { button, key } of buttons)
      button.setAttribute("aria-pressed", String(key === origin));
  }

  const buttons = filters.map(({ key, label }) => {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.fileOrigin = key;
    button.onclick = () => {
      if (origin === key) return;
      origin = key;
      regroup();
      paint(1);
    };
    origins.append(button);
    return { button, key, label };
  });

  function paint(requested?: number) {
    const term = fileNameKey(search.value.trim());
    const matches = term ? groups.filter(group => group.search.includes(term)) : groups;
    const max = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
    const active = document.activeElement;
    const selected = requested === undefined && active instanceof HTMLElement && rows.contains(active)
      ? active.dataset.artifact : undefined;
    if (selected) {
      const index = matches.findIndex(group => group.latest.id === selected);
      if (index >= 0) requested = Math.floor(index / PAGE_SIZE) + 1;
    }
    page = Math.min(Math.max(1, requested ?? page), max);
    const start = (page - 1) * PAGE_SIZE;
    const summary = term ? `${matches.length} / ${groups.length}` : String(groups.length);
    if (count.textContent !== summary) count.textContent = summary;
    pages.hidden = max === 1;
    prev.setAttribute("aria-disabled", String(page === 1));
    next.setAttribute("aria-disabled", String(page === max));
    if (active !== jump) jump.value = String(page);
    total.textContent = `/ ${max}`;
    // The filtered upload need not be the latest version in the room.
    const cards = matches.slice(start, start + PAGE_SIZE)
      .map(g => artifactMarkup(g.latest, origin === "all" ? g.versions : undefined));
    setHtml(rows, cards.join("") || `<p class="inspector-caption">${term ? tr("No matching files") : tr("Files attached to messages are collected here.")}</p>`);
    if (selected && !active?.isConnected) {
      // Never transfer keyboard activation to a newer version of the file.
      const same = [...rows.querySelectorAll("button")].find(el => el.dataset.artifact === selected);
      (same ?? (search.hidden ? root : search)).focus({ preventScroll: true });
    }
  }

  root.tabIndex = -1;
  search.oninput = () => paint(1);
  prev.onclick = () => paint(page - 1);
  next.onclick = () => paint(page + 1);
  function goToPage() {
    const value = Number(jump.value);
    if (Number.isSafeInteger(value) && value > 0) paint(value);
    jump.value = String(page);
  }
  jump.onchange = goToPage;
  jump.onkeydown = e => {
    if (isImeComposing(e)) return;
    if (e.key === "Enter") {
      goToPage();
      jump.select();
    }
    if (e.key === "Escape") jump.value = String(page);
  };

  return () => {
    if (catalog !== model().artifacts) {
      catalog = model().artifacts;
      regroup();
    }
    heading.textContent = tr("Chat files");
    root.setAttribute("aria-label", tr("Chat files"));
    results.hidden = !roomId || !ui.snapshot?.modules?.includes("work");
    results.textContent = tr("Work results") + " ↗";
    origins.setAttribute("aria-label", tr("Uploaded by"));
    for (const { button, label } of buttons) button.textContent = tr(label);
    search.placeholder = tr("Find by file name");
    search.setAttribute("aria-label", search.placeholder);
    jump.setAttribute("aria-label", tr("File page"));
    prev.setAttribute("aria-label", tr("Previous page"));
    next.setAttribute("aria-label", tr("Next page"));
    paint();
  };
}
