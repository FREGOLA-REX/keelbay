import { api } from "./api.js";
import { refresh } from "./data.js";
import { render as renderApp } from "./render.js";
import { syncUrlFromState } from "./router.js";
import { formatBytes } from "./format.js";
import { language, tr } from "./locale.js";
import type { Command } from "./palette.js";
import { $, model, ui } from "./state.js";

type Hit = {
  ref: string;
  source: string;
  messageId: string;
  time: string;
  line?: number;
  excerpt?: string;
  match?: { start: number; end: number };
  attachmentOffset: number;
  attachment: { name: string; version: number; byteSize: number };
};
type Coverage = { checked: number; unsupported: number; unavailable: number };
type Page = { matches: Hit[]; nextCursor: string | null; coverage: Coverage[] };
type Receipt = { attachments: { artifactId?: string; hash?: string }[] };

const SEARCH_DELAY_MS = 140;

function report(counts: Coverage, more: boolean, hits: number) {
  const { checked, unsupported, unavailable } = counts;
  const zh = language() === "zh-CN";
  const empty = !checked && (unsupported || unavailable)
    ? (zh ? "没有可查的文本文件" : "No text files could be searched")
    : (zh ? "已查文件中无匹配" : "No match in the files checked");
  return [
    hits ? "" : more ? (zh ? "正在查找…" : "Searching…") : empty,
    zh ? `本页已查 ${checked} 份` : `Checked on this page: ${checked}`,
    unsupported && (zh ? `不支持 ${unsupported} 份` : `Unsupported: ${unsupported}`),
    unavailable && (zh ? `不可用 ${unavailable} 份` : `Unavailable: ${unavailable}`),
    more && hits && (zh ? "下一页继续查找" : "Continue on next page"),
  ].filter(Boolean).join(" · ");
}

/** One ongoing operation, including the gap between selecting a version
 * and loading its viewer. The palette stays underneath for a second look. */
export function bindFileSearch(
  render: (rows?: Command[]) => void,
  inspect: (roomId: string, messageId: string) => void,
  onLeaveContext?: () => void,
) {
  const dialog = $("palette") as HTMLDialogElement;
  const input = $("paletteInput") as HTMLInputElement;
  const toggle = $("paletteFiles") as HTMLButtonElement;
  const filters = $("fileFilters");
  const room = $("fileRoom") as HTMLSelectElement;
  const field = $("fileField") as HTMLSelectElement;
  const partial = $("partialCode") as HTMLInputElement;
  const whole = $("wholeName") as HTMLInputElement;
  const previous = $("filePrevious") as HTMLButtonElement;
  const next = $("fileNext") as HTMLButtonElement;
  const feedback = $("fileFeedback");
  const active = () => !filters.hidden;
  let request: AbortController | undefined;
  let timer: number | undefined;
  let cursors: string[] = [];
  let summary = "";
  const byText = () => field.value === "attachmentText";

  function cancel() {
    clearTimeout(timer);
    request?.abort();
    request = undefined;
  }

  function begin() {
    cancel();
    request = new AbortController();
    return request.signal;
  }

  function status(message = "", retry = false) {
    feedback.textContent = message;
    feedback.hidden = !message;
    if (retry) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = tr("Search again");
      button.onclick = () => {
        input.focus();
        search();
      };
      feedback.append(button);
    }
  }

  function changed() {
    previous.disabled = next.disabled = true;
    render([]);
    status(tr("The source changed or is unavailable. Search again to check the current version."), true);
  }

  async function open(hit: Hit) {
    const signal = begin();
    input.focus();
    status(tr("Opening file…"));
    try {
      const { ref, attachmentOffset } = hit;
      const receipt = await api.tool<Receipt>("read", { ref, attachmentOffset, attachmentLimit: 1 }, signal);
      if (signal.aborted) return;
      const selected = receipt.attachments[0];
      if (!selected?.artifactId) return changed();
      const lookup = () => model().artifacts.find((f) => f.id === selected.artifactId);
      if (!lookup()) await refresh();
      const viewer = await import("./viewer/index.js");
      if (signal.aborted || !dialog.open) return;
      const file = lookup();
      if (
        !file ||
        file.conversationId !== hit.source ||
        file.hash !== selected.hash ||
        file.version !== hit.attachment.version ||
        file.originalName !== hit.attachment.name
      )
        return changed();
      status(summary);
      dialog.close();
      if (ui.selection.kind !== "room" && ui.selection.kind !== "session") {
        onLeaveContext?.();
        ui.selection = { kind: "room", id: hit.source };
        ui.roomId = hit.source;
        renderApp();
        syncUrlFromState("replace");
      }
      await viewer.openViewer(file.id, hit.match);
    } catch {
      if (!signal.aborted) changed();
    }
  }

  function show(result: Page, counts: Coverage) {
    const names = new Map(model().rooms.map((r) => [r.id, r.name]));
    const date = new Intl.DateTimeFormat(language(), { month: "short", day: "numeric", year: "numeric" });
    const page = cursors.length + 1;
    $("filePage").textContent = String(page);
    previous.disabled = page === 1;
    next.disabled = !result.nextCursor;
    next.onclick = () => {
      if (result.nextCursor) changePage([...cursors, result.nextCursor]);
    };
    render(
      result.matches.map((hit) => ({
        group: "",
        glyph: "v" + hit.attachment.version,
        label: hit.attachment.name,
        passage: hit.excerpt,
        hint: [
          names.get(hit.source) ?? tr("Room"),
          date.format(new Date(hit.time)),
          formatBytes(hit.attachment.byteSize),
          hit.line && (language() === "zh-CN" ? `第 ${hit.line} 行` : `Line ${hit.line}`),
        ].filter(Boolean).join(" · "),
        source: () => {
          cancel();
          dialog.close();
          inspect(hit.source, hit.messageId);
        },
        run: () => void open(hit),
      })),
    );
    summary = byText() ? report(counts, !!result.nextCursor, result.matches.length)
      : result.matches.length ? "" : tr("No matching files");
    status(summary);
  }

  function changePage(path: string[], delay = false) {
    const signal = begin();
    cursors = path;
    const args = {
      field: field.value,
      query: input.value.trim(),
      substring: byText() ? partial.checked : !whole.checked,
      roomId: room.value || undefined,
      limit: 10,
      cursor: path.at(-1),
    };
    if (previous.matches(":focus") || next.matches(":focus")) input.focus();
    previous.disabled = next.disabled = true;
    $("filePage").textContent = String(path.length + 1);
    render([]);
    if (byText() && !args.query) return status(tr("Enter a phrase from a UTF-8 text file."));
    status(tr("Loading…"));
    timer = window.setTimeout(
      async () => {
        try {
          const counts: Coverage = { checked: 0, unsupported: 0, unavailable: 0 };
          // Empty scan windows do not mean the end of the search. Keep
          // them inside this UI page, cancellable between server requests.
          while (!signal.aborted && dialog.open) {
            const result = await api.tool<Page>("search", args, signal);
            if (signal.aborted || !dialog.open) return;
            if (!byText()) return show(result, counts);
            for (const row of result.coverage) {
              counts.checked += row.checked;
              counts.unsupported += row.unsupported;
              counts.unavailable += row.unavailable;
            }
            if (result.matches.length || !result.nextCursor) return show(result, counts);
            args.cursor = result.nextCursor;
            status(report(counts, true, 0));
          }
        } catch (error) {
          if (signal.aborted) return;
          if (error instanceof Error && error.message === "stale_cursor") changed();
          else status(tr("Could not search files. Try again."), true);
        }
      },
      delay ? SEARCH_DELAY_MS : 0,
    );
  }

  function search(delay = false) {
    changePage([], delay);
  }

  function updateField() {
    whole.parentElement!.hidden = byText();
    partial.parentElement!.hidden = !byText();
    const label = byText() ? tr("Find text in files") : tr("Find by file name");
    input.placeholder = label;
    input.setAttribute("aria-label", label);
    search();
  }

  function setMode(files: boolean) {
    cancel();
    filters.hidden = !files;
    toggle.setAttribute("aria-pressed", String(files));
    status();
    if (!files) {
      input.placeholder = tr("Jump to a room or session, or run an action…");
      input.setAttribute("aria-label", tr("Quick find…"));
      return;
    }
    room.replaceChildren(new Option(tr("All rooms"), ""), ...model().rooms.map((r) => new Option(r.name, r.id)));
    partial.checked = whole.checked = false;
    field.selectedIndex = 0;
    updateField();
  }

  toggle.onclick = () => {
    setMode(!active());
    if (!active()) render();
    input.focus();
  };
  field.onchange = updateField;
  room.onchange = partial.onchange = whole.onchange = () => search();
  previous.onclick = () => changePage(cursors.slice(0, -1));
  dialog.addEventListener("close", () => {
    if (!dialog.open) cancel();
  });
  return {
    search,
    active,
    reset() {
      toggle.hidden = !ui.snapshot?.modules?.includes("context");
      setMode(false);
    },
  };
}
