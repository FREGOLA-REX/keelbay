import { parsePatch, matchesPatchManifest, type PatchFile, type PatchRow } from "@keelbay/core";
import { escapeHtml as h } from "../format.js";
import { language, tr } from "../locale.js";
import { codeLang } from "./kind.js";
import "./diff.css";

const maxLines = 12_000;
const maxCharacters = 2_000_000;
/** Files above this row count switch automatically to fixed-height viewport virtualization (`UX-PRE-04`). */
const VIRTUAL_THRESHOLD = 120;
const VIRTUAL_ROW_HEIGHT = 22;
const VIRTUAL_OVERSCAN = 20;
const HIGHLIGHT_CHUNK_LINES = 24;
/** Skip Shiki tokenization on pathologically long lines (e.g. minified blobs / 10k+ char lines). */
const MAX_HIGHLIGHT_LINE_CHARS = 1200;

export type DiffSelection = {
  index: number;
  manifest?: string[];
  targetFile?: string;
  targetLine?: number;
};

export type DiffRenderOptions = {
  onViewSource?: () => void;
  /** Optional height constraint (px) for virtualized scroll pane inside inline workbench panels. */
  virtualViewportHeight?: number;
};

export type DiffHandle = {
  selectFile: (index: number, focusLine?: number) => void;
  jumpToFile: (path: string, focusLine?: number) => boolean;
  fileCount: () => number;
  dispose: () => void;
};

const title = ({ from, to }: { from: string; to: string }) =>
  to === "/dev/null" ? from : from === to || from === "/dev/null" ? to : from + " → " + to;

function filePathForLang(f: PatchFile): string {
  return f.to !== "/dev/null" ? f.to : f.from;
}

function stats(added: number, removed: number) {
  return `<span class="delta-counts"><span aria-label="${language() === "zh-CN" ? `新增 ${added} 行` : `${added} additions`}">+${added}</span><span aria-label="${language() === "zh-CN" ? `删除 ${removed} 行` : `${removed} deletions`}">−${removed}</span></span>`;
}

function rowHtml(r: PatchRow, rowIdx: number, highlightedCode?: string, anchored = false): string {
  if (r.before === undefined && r.after === undefined) {
    return `<div class="delta-range" data-row-idx="${rowIdx}">${h(r.raw)}</div>`;
  }
  const kind = r.before === undefined ? "add" : r.after === undefined ? "remove" : "same";
  const body = highlightedCode ?? h(r.raw.slice(1));
  const lineAttr = r.after !== undefined ? ` data-after-line="${r.after}"` : r.before !== undefined ? ` data-before-line="${r.before}"` : "";
  return `<div class="delta-line ${kind}${anchored ? " delta-anchor" : ""}" data-row-idx="${rowIdx}"${lineAttr}><span class="delta-num">${r.before ?? ""}</span><span class="delta-num">${r.after ?? ""}</span><span class="delta-sign">${h(r.raw[0] ?? " ")}</span><code class="shiki">${body}</code></div>`;
}

/** Find best row index in a parsed patch file matching a 1-based target line number. */
function findRowIndexForLine(rows: readonly PatchRow[], targetLine: number): number {
  let idx = rows.findIndex((r) => r.after === targetLine);
  if (idx >= 0) return idx;
  idx = rows.findIndex((r) => r.before === targetLine);
  if (idx >= 0) return idx;
  // Nearest line after targetLine
  idx = rows.findIndex((r) => (r.after ?? r.before ?? 0) >= targetLine);
  return idx >= 0 ? idx : 0;
}

export async function renderDiff(
  stage: HTMLElement,
  text: string,
  selection: DiffSelection,
  options: DiffRenderOptions = {},
): Promise<DiffHandle | undefined> {
  const fits = text.length <= maxCharacters && text.split("\n", maxLines + 1).length <= maxLines;
  const files = fits ? await parsePatch(text, { rows: true, allowBinarySummary: true }) : undefined;
  if (files && selection.manifest && !matchesPatchManifest(files, selection.manifest)) {
    stage.innerHTML = `<p class="viewer-error" role="alert">${tr("The submitted file list does not match this patch. Check the original before accepting.")}</p>`;
    return undefined;
  }
  if (!files) {
    const note = !fits
      ? tr("This patch is too large to show side-by-side.")
      : tr("This patch could not be rendered as a side-by-side diff.");
    const actionHint = options.onViewSource
      ? tr("Click View source to inspect the raw diff.")
      : tr("Click View source or Download original to inspect the exact changes.");
    stage.innerHTML = `<p class="viewer-note">${note} ${actionHint}</p>
      <button type="button" class="button secondary" data-view-source>${language() === "zh-CN" ? "查看原文" : "View source"}</button>`;
    stage.querySelector("button")!.onclick = () => {
      if (options.onViewSource) options.onViewSource();
      else document.querySelector<HTMLButtonElement>('#fileTabs [data-viewer-tab="source"]')?.click();
    };
    return undefined;
  }

  const added = files.reduce((sum, file) => sum + file.added, 0);
  const removed = files.reduce((sum, file) => sum + file.removed, 0);
  const binarySuffix = language() === "zh-CN" ? " (二进制)" : " (binary)";
  stage.innerHTML = `<div class="delta-bar">
    <div class="delta-total"><strong>${language() === "zh-CN" ? `${files.length} 个文件` : `${files.length} ${files.length === 1 ? "file" : "files"}`}</strong>${stats(added, removed)}</div>
    <select aria-label="${tr("Changed file")}">${files.map((f, i) => `<option value="${i}">${i + 1}. ${h(title(f))}${f.kind === "binary" ? binarySuffix : ""}</option>`).join("")}</select>
    <div class="delta-nav"><button type="button" aria-label="${tr("Previous file")}">‹</button><button type="button" aria-label="${tr("Next file")}">›</button></div>
    </div><section class="delta-file" aria-label="${tr("File changes")}"></section>`;

  const select = stage.querySelector("select")!;
  const [prev, next] = stage.querySelectorAll("button");
  const panel = stage.querySelector("section")!;
  let activeToken = 0;
  let cleanupCurrent: (() => void) | undefined;

  const show = (index: number, focusLine?: number) => {
    const f = files[index];
    if (!f) return;
    cleanupCurrent?.();
    cleanupCurrent = undefined;
    const token = ++activeToken;
    select.selectedIndex = selection.index = index;
    const focused = document.activeElement;
    prev.disabled = index === 0;
    next.disabled = index === files.length - 1;
    if ((prev.disabled && focused === prev) || (next.disabled && focused === next)) select.focus();

    const digits = f.rows.reduce((n, r) => Math.max(n, r.before ?? 0, r.after ?? 0), 0).toString().length;
    panel.style.setProperty("--line-width", Math.min(7, digits + 1) + "ch");

    const lang = codeLang(filePathForLang(f));
    const canHighlight = lang !== "text";
    const virtualized = f.kind === "text" && f.rows.length > VIRTUAL_THRESHOLD;
    const anchorRowIdx = focusLine !== undefined ? findRowIndexForLine(f.rows, focusLine) : -1;

    panel.innerHTML = `<details><summary><strong aria-live="polite">${h(title(f)).replaceAll("/", "/<wbr>")}</strong>${stats(f.added, f.removed)}</summary><pre>${h(f.headers.join("\n"))}</pre></details>
      <div class="delta-code${virtualized ? " is-virtualized" : ""}" role="region" aria-label="${tr("Old line, new line and source")}" data-total-rows="${f.rows.length}" data-virtualized="${virtualized}"></div>`;

    const codeHost = panel.querySelector<HTMLElement>(".delta-code")!;
    if (f.kind === "metadata") {
      codeHost.innerHTML = `<p class="viewer-note">${tr("Only file metadata changed. Expand the header for details.")}</p>`;
      if (stage.parentElement) stage.parentElement.scrollTop = 0;
      return;
    }
    if (f.kind === "binary") {
      const viewSourceLabel = language() === "zh-CN" ? "查看原文" : "View source";
      codeHost.innerHTML = `<div class="delta-binary-notice" data-binary-file="true"><p class="viewer-note">${tr("This file has binary changes and cannot be shown line by line. Click View source to inspect the raw diff.")}</p><button type="button" class="button secondary" data-view-source>${viewSourceLabel}</button></div>`;
      codeHost.querySelector<HTMLButtonElement>("[data-view-source]")!.onclick = () => {
        if (options.onViewSource) options.onViewSource();
        else document.querySelector<HTMLButtonElement>('#fileTabs [data-viewer-tab="source"]')?.click();
      };
      if (stage.parentElement) stage.parentElement.scrollTop = 0;
      return;
    }

    // Per-file highlighted-line cache keyed by row index; chunked async highlighting cancels cleanly on switch.
    const highlighted = new Map<number, string>();
    const pendingChunks = new Set<number>();

    const highlightRange = (startIdx: number, endIdx: number, onChunkReady: () => void) => {
      if (!canHighlight) return;
      const firstChunk = Math.floor(startIdx / HIGHLIGHT_CHUNK_LINES);
      const lastChunk = Math.floor(Math.max(startIdx, endIdx - 1) / HIGHLIGHT_CHUNK_LINES);
      const chunksToRun: Array<{ chunkId: number; indices: number[]; rawLines: string[] }> = [];
      for (let chunkId = firstChunk; chunkId <= lastChunk; chunkId++) {
        if (pendingChunks.has(chunkId)) continue;
        const cStart = chunkId * HIGHLIGHT_CHUNK_LINES;
        const cEnd = Math.min(f.rows.length, cStart + HIGHLIGHT_CHUNK_LINES);
        const indices: number[] = [];
        const rawLines: string[] = [];
        for (let i = cStart; i < cEnd; i++) {
          if (highlighted.has(i)) continue;
          const r = f.rows[i]!;
          if (r.before === undefined && r.after === undefined) continue;
          const body = r.raw.slice(1);
          if (body.length > MAX_HIGHLIGHT_LINE_CHARS || body.includes("\0")) continue;
          indices.push(i);
          rawLines.push(body);
        }
        if (!indices.length) continue;
        pendingChunks.add(chunkId);
        chunksToRun.push({ chunkId, indices, rawLines });
      }
      if (!chunksToRun.length) return;
      // Yield each 24-line highlight slice to the event loop so 60fps scrolling never drops a frame (`UX-PRE-04`).
      const runNext = (pos: number) => {
        if (pos >= chunksToRun.length || token !== activeToken || !codeHost.isConnected) return;
        const { indices, rawLines } = chunksToRun[pos]!;
        void import("./highlight.js")
          .then(({ highlightLines }) => highlightLines(rawLines, lang))
          .then((htmlLines) => {
            if (token !== activeToken || !codeHost.isConnected) return;
            for (let k = 0; k < indices.length; k++) {
              highlighted.set(indices[k]!, htmlLines[k]!);
            }
            onChunkReady();
            if (pos + 1 < chunksToRun.length) window.setTimeout(() => runNext(pos + 1), 0);
          })
          .catch(() => {
            // Fall back silently to plain escaped text if Shiki fails to load.
          });
      };
      window.setTimeout(() => runNext(0), 16);
    };

    if (!virtualized) {
      const paintAll = () => {
        if (token !== activeToken || !codeHost.isConnected) return;
        codeHost.innerHTML = f.rows
          .map((r, i) => rowHtml(r, i, highlighted.get(i), i === anchorRowIdx))
          .join("");
      };
      paintAll();
      if (anchorRowIdx >= 0) {
        const anchorEl = codeHost.querySelector<HTMLElement>(`[data-row-idx="${anchorRowIdx}"]`);
        anchorEl?.scrollIntoView({ block: "center", behavior: "instant" });
      } else if (stage.parentElement) {
        stage.parentElement.scrollTop = 0;
      }
      highlightRange(0, f.rows.length, () => {
        if (token !== activeToken || !codeHost.isConnected) return;
        // Patch ONLY the <code> children in place so selection/scroll stay untouched!
        for (const [idx, markup] of highlighted) {
          const el = codeHost.querySelector<HTMLElement>(`[data-row-idx="${idx}"] > code`);
          if (el && el.dataset.hl !== "1") {
            el.dataset.hl = "1";
            el.innerHTML = markup;
          }
        }
      });
      return;
    }

    // ── Virtualized 2,000+ line diff viewport (`UX-PRE-04`) ──
    const totalHeight = f.rows.length * VIRTUAL_ROW_HEIGHT;
    const viewport = document.createElement("div");
    viewport.className = "delta-virtual-scroll";
    if (options.virtualViewportHeight) {
      viewport.style.maxHeight = `${options.virtualViewportHeight}px`;
    }
    const spacer = document.createElement("div");
    spacer.className = "delta-virtual-spacer";
    spacer.style.height = `${totalHeight}px`;
    const windowEl = document.createElement("div");
    windowEl.className = "delta-virtual-window";
    spacer.append(windowEl);
    viewport.append(spacer);
    codeHost.replaceChildren(viewport);

    let lastStart = -1;
    let lastEnd = -1;
    let scrollRaf = 0;

    const paintWindow = (force = false) => {
      if (token !== activeToken || !viewport.isConnected) return;
      const viewHeight = viewport.clientHeight || options.virtualViewportHeight || 520;
      const scrollTop = viewport.scrollTop;
      const start = Math.max(0, Math.floor(scrollTop / VIRTUAL_ROW_HEIGHT) - VIRTUAL_OVERSCAN);
      const visibleCount = Math.ceil(viewHeight / VIRTUAL_ROW_HEIGHT) + VIRTUAL_OVERSCAN * 2;
      const end = Math.min(f.rows.length, start + visibleCount);
      if (!force && start === lastStart && end === lastEnd) return;
      lastStart = start;
      lastEnd = end;
      windowEl.style.transform = `translateY(${start * VIRTUAL_ROW_HEIGHT}px)`;
      const parts: string[] = [];
      for (let i = start; i < end; i++) {
        parts.push(rowHtml(f.rows[i]!, i, highlighted.get(i), i === anchorRowIdx));
      }
      windowEl.innerHTML = parts.join("");
      highlightRange(start, end, () => {
        if (token !== activeToken || !windowEl.isConnected) return;
        for (const el of windowEl.querySelectorAll<HTMLElement>("[data-row-idx] > code")) {
          if (el.dataset.hl === "1") continue;
          const idx = Number(el.parentElement?.dataset.rowIdx);
          const markup = highlighted.get(idx);
          if (markup !== undefined) {
            el.dataset.hl = "1";
            el.innerHTML = markup;
          }
        }
      });
    };

    const onScroll = () => {
      if (scrollRaf) return;
      scrollRaf = window.requestAnimationFrame(() => {
        scrollRaf = 0;
        paintWindow(false);
      });
    };
    viewport.addEventListener("scroll", onScroll, { passive: true });
    cleanupCurrent = () => {
      if (scrollRaf) {
        window.cancelAnimationFrame(scrollRaf);
        scrollRaf = 0;
      }
      viewport.removeEventListener("scroll", onScroll);
    };

    if (anchorRowIdx >= 0) {
      const targetTop = Math.max(0, anchorRowIdx * VIRTUAL_ROW_HEIGHT - 120);
      viewport.scrollTop = targetTop;
    } else {
      viewport.scrollTop = 0;
      if (stage.parentElement) stage.parentElement.scrollTop = 0;
    }
    paintWindow(true);
  };

  select.onchange = () => show(select.selectedIndex);
  prev.onclick = () => show(select.selectedIndex - 1);
  next.onclick = () => show(select.selectedIndex + 1);

  let initialIndex = Math.min(Math.max(0, selection.index), files.length - 1);
  if (selection.targetFile) {
    const matched = files.findIndex(
      (f) => f.to === selection.targetFile || f.from === selection.targetFile || title(f) === selection.targetFile,
    );
    if (matched >= 0) initialIndex = matched;
  } else if (selection.index === 0 && files[0]?.kind === "binary") {
    const firstText = files.findIndex((f) => f.kind === "text");
    if (firstText >= 0) initialIndex = firstText;
  }
  show(initialIndex, selection.targetLine);

  return {
    selectFile: (index: number, focusLine?: number) => show(index, focusLine),
    jumpToFile: (path: string, focusLine?: number) => {
      const matched = files.findIndex((f) => f.to === path || f.from === path || title(f) === path);
      if (matched < 0) return false;
      show(matched, focusLine);
      return true;
    },
    fileCount: () => files.length,
    dispose: () => {
      activeToken++;
      cleanupCurrent?.();
      cleanupCurrent = undefined;
    },
  };
}
