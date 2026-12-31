import { language, tr } from "./locale.js";
import { candidateLabel, outputName, resultStatuses } from "./work-controls.js";
import { accessHistory } from "./access-history.js";
import { enhanceProse, escapeHtml as h, formatBytes, richText } from "./format.js";
import { appendOriginal } from "./original-text.js";
import { model, session, ui } from "./state.js";
import { downloadOriginal, readOriginal } from "./work-original.js";
import { scheduleRefresh } from "./data.js";
import { render } from "./render.js";
import { syncUrlFromState } from "./router.js";
import type { SourceMatch } from "./viewer/source.js";

export type Result = {
  workId: string;
  workRevision: number;
  candidateChoice?: import("./work-model.js").CandidateChoice;
  releaseId?: string;
  acceptanceId?: string;
  deliveryId?: string;
  stepId?: string;
  sourceRoomId: string;
  roomId: string;
  createdAt: string;
  status: keyof typeof resultStatuses;
  objective?: string;
  name: string;
  kind: string;
  fileBytes?: number;
  fileVersion?: number;
  originalBytes?: number;
  mime?: string;
  readerCount?: number;
  availableReaders?: string[];
  attemptId?: string;
  ref?: string;
  hash?: string;
  stamp: string;
  match?: SourceMatch;
  matchInExcerpt?: number;
  line?: number;
  excerpt?: string;
};

function audience(r: Result) {
  if (!r.releaseId) return "";
  const readers = (r.availableReaders ?? []).map(id => session(id)?.alias).filter(Boolean).map(alias => "@" + alias);
  const text = readers.length ? (language() === "zh-CN" ? "可读取的成员 " : "Available to ") + readers.join(", ") : tr("No current readers");
  const unavailable = (r.readerCount ?? 0) - readers.length;
  return `<small>${h(text)}${unavailable && readers.length ? " · " + unavailable + (language() === "zh-CN" ? " 位暂不可读" : " unavailable") : ""}</small>`;
}

function passage(r: Result) {
  const { match, excerpt, matchInExcerpt: at } = r;
  if (!excerpt || !match || at === undefined) return "";
  const end = at + match.end - match.start;
  return `<p class="result-excerpt">${h(excerpt.slice(0, at))}<mark>${h(excerpt.slice(at, end))}</mark>${h(excerpt.slice(end))}</p>`;
}

async function showText(preview: HTMLElement, text: string, kind: string) {
  const raw = document.createElement("pre");
  appendOriginal(raw, text);
  if (kind === "text" && !text.includes("\0")) {
    preview.innerHTML = richText(text, false);
    await enhanceProse(preview);
    if (preview.querySelector(".prose")) {
      // Keep the verified original outside the Markdown / HTML parser.
      const source = document.createElement("details");
      source.className = "output-source";
      const summary = document.createElement("summary");
      summary.textContent = tr("Original");
      raw.className = "original-copy";
      source.append(summary, raw);
      preview.append(source);
      return;
    }
  }
  preview.replaceChildren(raw);
}

export function card(r: Result) {
  const el = document.createElement("article");
  el.className = "result-card";
  el.dataset.workId = r.workId;
  if (r.releaseId) el.dataset.releaseId = r.releaseId;
  if (r.deliveryId) el.dataset.deliveryId = r.deliveryId;
  if (r.releaseId || r.match || r.acceptanceId || r.deliveryId) el.dataset.resultStamp = r.stamp;
  const room = (id: string) => h(model().rooms.find(x => x.id === id)?.name ?? tr("Previous room"));
  const path = r.sourceRoomId === r.roomId ? room(r.roomId) : room(r.sourceRoomId) + " → " + room(r.roomId);
  const date = new Date(r.createdAt).toLocaleString(language(), { dateStyle: "medium", timeStyle: "short" });
  const file = r.fileBytes !== undefined;
  const title = file ? r.name : (r.objective ?? tr("Earlier work"));
  const detail = file ? r.objective : outputName(r.name);
  const locator = r.line && (language() === "zh-CN" ? `第 ${r.line} 行` : `Line ${r.line}`);
  const metadata = [tr("Revision") + " " + r.workRevision, r.fileVersion && "v" + r.fileVersion,
    r.stepId && r.stepId !== "s1" && r.stepId, date, file && formatBytes(r.fileBytes!), locator].filter(Boolean).join(" · ");
  el.innerHTML = `<div class="result-line">
    <strong title="${h(r.name)}">${h(title)}</strong><span class="work-tag" data-result-status="${h(r.status)}">${r.candidateChoice && r.status === "accepted" ? tr("Work accepted") : resultStatuses[r.status]}</span>
    </div>${detail ? `<p>${h(detail)}</p>` : ""}
    ${r.candidateChoice ? `<strong data-candidate-choice>${h(candidateLabel[r.candidateChoice])}</strong>` : ""}
    <small>${path}</small><small>${h(metadata)}</small>${audience(r)}
    ${r.status === "supported" ? `<small>${tr("For historical checks only. The source work has changed.")}</small>` : ""}
    ${passage(r)}
    <div class="work-row">
    ${r.attemptId ? `<button type="button" class="button secondary" data-original>${tr("View original")}</button>` : ""}
    ${r.attemptId && file ? `<button type="button" class="button secondary" data-download>${tr("Download original")}</button>` : ""}
    <button type="button" class="home-link" data-show-work="${h(r.workId)}" data-origin="${h(r.sourceRoomId)}">${tr("Open source work ↗")}</button>
    </div><div data-preview aria-live="polite"></div>
    ${r.releaseId ? accessHistory("release", r.releaseId) : ""}`;
  const preview = el.querySelector<HTMLElement>("[data-preview]")!;
  const current = () => {
    const hostDialog = el.closest("dialog");
    return el.isConnected && (!hostDialog || hostDialog.open) && !el.closest("[hidden]");
  };
  for (const button of el.querySelectorAll<HTMLButtonElement>("[data-original],[data-download]")) {
    button.onclick = async () => {
      if (!r.attemptId || !r.ref || !r.hash || r.originalBytes === undefined) return;
      if (preview.childElementCount) {
        preview.replaceChildren();
        if (!r.releaseId && !r.acceptanceId && !r.deliveryId && !r.match) delete el.dataset.resultStamp;
        button.textContent = tr("View original");
        return;
      }
      const { workId, attemptId, ref, releaseId, acceptanceId, deliveryId, name, originalBytes: byteSize } = r;
      const load = (active: () => boolean) =>
        readOriginal({ workId, attemptId, ref, releaseId, acceptanceId, deliveryId }, r.hash, active, { name, byteSize });
      button.disabled = true;
      preview.textContent = tr("Checking original…");
      try {
        if (button.hasAttribute("data-download")) {
          const original = await load(current);
          if (current()) downloadOriginal(original);
          preview.replaceChildren();
          return;
        }
        el.dataset.resultStamp = r.stamp;
        scheduleRefresh();
        if (file || r.match) {
          const original = await load(current);
          if (!current()) return;
          const { openWorkFile } = await import("./viewer/index.js");
          if (!current()) return;
          preview.replaceChildren();
          const hostDialog = el.closest("dialog");
          if (hostDialog?.open) hostDialog.close();
          if (ui.selection.kind !== "room" && ui.selection.kind !== "session") {
            const targetRoom = r.sourceRoomId || ui.roomId;
            if (targetRoom) {
              ui.selection = { kind: "room", id: targetRoom };
              ui.roomId = targetRoom;
              render();
              syncUrlFromState("replace");
            }
          }
          await openWorkFile({
            workId,
            name, byteSize, mime: r.mime ?? (r.kind === "report" ? "application/json" : "text/plain"),
            caption: metadata, match: r.match, anchor: el,
            load: async () => original,
          });
        } else {
          const original = await load(current);
          const { decodeSource } = await import("./viewer/source.js");
          const text = decodeSource(await original.blob.arrayBuffer());
          if (!current()) return;
          await showText(preview, text, r.kind);
          button.textContent = tr("Hide original");
        }
      } catch {
        preview.textContent = tr("This version could not be verified. Refresh to check its availability.");
      } finally {
        button.disabled = false;
      }
    };
  }
  return el;
}
