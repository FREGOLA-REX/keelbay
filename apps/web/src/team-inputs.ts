import { WORK_ROOM_PAGE_SIZE, WORK_SOURCE_LIMIT, workMessageText } from "@keelbay/core";
import { replyDecision } from "./acceptance.js";
import { api } from "./api.js";
import { escapeHtml as h, formatBytes } from "./format.js";
import { language, tr } from "./locale.js";
import { ui } from "./state.js";
import { resultStatuses } from "./work-controls.js";

type Shared = {
  releaseId: string;
  binding?: { releaseId: string; requireCurrent: boolean };
  objective?: string;
  name?: string;
  fileName?: string;
  createdAt: string;
  workRevision: number;
  status: "current" | "supported" | "unavailable";
  availableReaders: string[];
  hash: string;
};

export type Material = { name: string; bytes: number; hash: string; fileVersion?: number };

const zh = () => language() === "zh-CN";
const excerpt = (text: string) => text.length > 86 ? Array.from(text).slice(0, 86).join("") + "…" : text;
function choice(binding: object, title: string, note: string, detail = "") {
  return `<label><input type="checkbox" name="material" value="${h(JSON.stringify(binding))}">
    <span><span data-title>${h(title)}</span><small><span data-note>${h(note)}</span>${h(detail)}</small></span></label>`;
}

function recent(roomId: string) {
  const snapshot = ui.snapshot;
  if (!snapshot) return "";
  const files = new Map(snapshot.artifacts.map(f => [f.id, f]));
  return snapshot.messages.filter(m => m.conversationId === roomId && !m.dispatch).reverse().map(m => {
    if (m.acceptanceRef && replyDecision(m.acceptanceRef) !== "active") return "";
    const binding = { messageId: m.id, revision: m.revision };
    const label = `${tr("Message")} #${m.seq} · v${m.revision}`;
    const text = !m.sourceClipped && workMessageText(m);
    const post = text ? choice(binding, excerpt(text), label) : "";
    return post + m.parts.map(p => {
      if (p.kind !== "artifact_ref") return "";
      const file = files.get(p.artifactId);
      return file && file.version === p.version
        ? choice({ ...binding, artifactId: file.id }, file.originalName, `v${p.version} · ${label}`, ` · ${formatBytes(file.byteSize)}`)
        : "";
    }).join("");
  }).join("");
}

export function materialPicker() {
  return `<div data-team-materials>
    <button class="button secondary" name="materials" formnovalidate>${zh() ? "选择原件（可选）" : "Choose originals (optional)"}</button>
  </div>`;
}

export async function loadMaterials(form: HTMLFormElement, roomId: string, members: string[]) {
  const panel = form.querySelector<HTMLElement>("[data-team-materials]")!;
  const beforeReleaseId = panel.dataset.before;
  const rows = await api.tool<Shared[]>("work_releases", { roomId, beforeReleaseId });
  if (!form.isConnected) return;
  if (!beforeReleaseId) {
    const messages = recent(roomId);
    panel.innerHTML = `<small>${zh()
      ? "每位作者和复核者都会收到所选原件。仅列出本房间已加载的消息、附件和全员可读的共享成果。"
      : "All authors and the reviewer receive your selection. Only loaded room posts, attachments and results shared with everyone on this team are listed."}</small>
      <fieldset><legend>${zh() ? "工作原件" : "Work originals"}</legend>${messages}</fieldset>
      <span role="status"></span>
      <button class="button secondary" name="materials" formnovalidate>${zh() ? "更多共享成果" : "More shared results"}</button>`;
  }
  const list = panel.querySelector("fieldset")!;
  const before = list.childElementCount;
  for (const row of rows) {
    if (!row.binding || !members.every(id => row.availableReaders.includes(id))) continue;
    const note = [resultStatuses[row.status], tr("Revision") + " " + row.workRevision,
      new Date(row.createdAt).toLocaleString(language())].join(" · ");
    const title = [row.fileName ?? row.name, row.objective && excerpt(row.objective)].filter(Boolean).join(" · ");
    list.insertAdjacentHTML("beforeend", choice(row.binding, title, note, " · " + row.hash.slice(0, 12)));
  }
  const more = panel.querySelector("button")!;
  const count = list.childElementCount;
  more.hidden = rows.length < WORK_ROOM_PAGE_SIZE;
  panel.dataset.before = rows.at(-1)?.releaseId ?? "";
  list.hidden = !count;
  materialCount(form);
  const target = list.children[before]?.querySelector("input") ?? (more.hidden ? form.querySelector("[name=objective]") : more);
  requestAnimationFrame(() => { if (form.isConnected && target instanceof HTMLElement) target.focus(); });
}

export function materialCount(form: HTMLFormElement) {
  const panel = form.querySelector<HTMLElement>("[data-team-materials]")!;
  const count = panel.querySelectorAll('input[name="material"]').length;
  const selected = panel.querySelectorAll('input[name="material"]:checked').length;
  const used = selected + "/" + WORK_SOURCE_LIMIT;
  panel.querySelector('[role="status"]')!.textContent = count
    ? (zh() ? `已选 ${used} · 可选 ${count} 项` : `${used} selected · ${count} available`)
    : (zh() ? "暂无可选原件" : "No originals available");
}

export function materialBindings(form: HTMLFormElement) {
  const items = new FormData(form).getAll("material");
  if (items.length > WORK_SOURCE_LIMIT) throw Error(zh()
    ? `最多选择 ${WORK_SOURCE_LIMIT} 项原件。` : `Choose up to ${WORK_SOURCE_LIMIT} originals.`);
  return items.length ? items.map(value => JSON.parse(String(value))) : undefined;
}

export function materialSummary(form: HTMLFormElement, materials?: Material[]) {
  if (!materials?.length) return "";
  const selected = Array.from(form.querySelectorAll('input[name="material"]:checked'), el => el.closest("label"));
  return `<strong>${zh() ? "发给每位成员的原件" : "Originals for every member"}</strong>` +
    materials.map((m, i) => `<div class="learning-item">${h(selected[i]?.querySelector("[data-title]")?.textContent ?? m.name)}
      <small>${h(selected[i]?.querySelector("[data-note]")?.textContent ?? "")}</small>
      <small>${formatBytes(m.bytes)} · SHA-256 ${h(m.hash.slice(0, 12))}…</small></div>`).join("");
}
