import { progressLabel } from "./work-progress.js";
import { language, tr } from "./locale.js";
import { api } from "./api.js";
import { escapeHtml as h } from "./format.js";
import { ui } from "./state.js";
import "./access-history.css";
type Subject = "grant" | "version" | "release";
type Recipient = {
  actor: string;
  epoch: number;
  current: boolean;
  excerpts: number;
  reads: number;
  openedRecords?: number;
  supplies: number;
  checks: number;
  lastCheckedAt?: string;
  lastExcerptAt?: string;
  lastReadAt?: string;
  lastSuppliedAt?: string;
  lastIndirectAt?: string;
};
type Report = {
  recipients: Recipient[];
  total: number;
  works: { workId: string; roomId: string; revision: number; createdAt: string; state: string }[];
  workCount: number | null;
  dependentVersions: number | null;
  nextCursor: string | null;
};
export function accessHistory(type: Subject, id: string, selected?: number) {
  if (!ui.snapshot?.modules?.includes("context")) return "";
  const size = selected === undefined ? "" : ` data-selected="${selected}"`;
  return `<details class="access-history" data-history-subject="${type}" data-reference="${h(id)}"${size}><summary>${tr("Access history")}</summary><div></div></details>`;
}
const units = {
  "search response": "次搜索返回", "original page": "页原件", "resource supplied": "次资源供给",
  "check run": "次检查", "recorded connection": "个有记录的连接", "dependent version": "个依赖版本",
  "linked work item": "项关联工作",
};
const count = (n: number, label: keyof typeof units, plural = label + "s") =>
  n + " " + (language() === "zh-CN" ? units[label] : n === 1 ? label : plural);
function describe(r: Recipient, type?: string, selected?: string) {
  const s = ui.snapshot?.sessions.find((s) => s.id === r.actor);
  const current = r.current && s && (s.bindingEpoch ?? 1) === r.epoch;
  const identity = s ? s.displayName + " · @" + s.alias : tr("Former session");
  const when = (value: string) => `<time datetime="${h(value)}">${h(new Date(value).toLocaleString(language()))}</time>`;
  const row = (title: string, last?: string) => (last ? `<div><span>${h(title)}</span>${when(last)}</div>` : "");
  return `<section class="access-recipient"><strong>${h(identity)}</strong>
    ${current ? "" : `<small>${language() === "zh-CN" ? "此前连接" : "Earlier connection"} · ${r.epoch}</small>`}
    ${row(count(r.excerpts, "search response"), r.lastExcerptAt)}
    ${row(count(r.reads, "original page"), r.lastReadAt)}
    ${selected && r.openedRecords ? `<small>${language() === "zh-CN" ? `所选 ${h(selected)} 条记录中，已有 ${r.openedRecords} 条返回过原件页。` : `Pages returned for ${r.openedRecords} of ${h(selected)} selected ${selected === "1" ? "record" : "records"}.`}</small>` : ""}
    ${row(count(r.supplies, "resource supplied", "resources supplied"), r.lastSuppliedAt)}
    ${row(count(r.checks, "check run"), r.lastCheckedAt)}
    ${type === "release" && r.reads ? "" : row(tr("Possible indirect access"), r.lastIndirectAt)}
    </section>`;
}
type OpenWork = (room: string, id: string) => void;
const loads = new WeakMap<HTMLDetailsElement, symbol>();
async function fetchPage(panel: HTMLDetailsElement, openWork: OpenWork, cursor?: string) {
  const token = Symbol();
  loads.set(panel, token);
  const body = panel.querySelector<HTMLElement>("div")!;
  const type = panel.dataset.historySubject;
  const current = () => panel.isConnected && panel.open && loads.get(panel) === token;
  body.setAttribute("aria-busy", "true");
  if (!cursor) body.innerHTML = `<small role="status">${tr("Checking saved receipts…")}</small>`;
  try {
    const r = await api.tool<Report>("access_history", { type, id: panel.dataset.reference, cursor });
    if (!current()) return;
    if (!cursor) {
      const metrics = [count(r.total, "recorded connection")];
      if (r.dependentVersions) metrics.push(count(r.dependentVersions, "dependent version"));
      if (r.workCount) metrics.push(count(r.workCount, "linked work item"));
      body.innerHTML = `<header>${h(metrics.join(" · "))}</header>
      <div class="access-list"></div>
      <small>${tr("Times show the latest record for each activity. Access does not prove use. Other apps may keep copies after access ends.")}</small>
      ${type === "grant" ? `<small>${tr("Older searches may have no excerpt record.")}</small>` : ""}
      ${r.dependentVersions === null || r.workCount === null ? `<small>${tr("Some dependencies cannot be checked while modules are off.")}</small>` : ""}
      <div class="access-actions"></div>`;
    }
    const list = body.querySelector<HTMLElement>(".access-list")!;
    list.insertAdjacentHTML("beforeend", r.recipients.map((row) => describe(row, type, panel.dataset.selected)).join(""));
    if (!cursor && !r.total) list.innerHTML = `<small>${tr("No recorded access through this path.")}</small>`;
    for (const w of r.works) {
      const item = document.createElement("section");
      item.className = "access-link";
      const room = ui.snapshot?.conversations.find((x) => x.id === w.roomId)?.title ?? tr("Earlier room");
      item.innerHTML = `<div><strong>${h(room)}</strong><small>${h(language() === "zh-CN" ? (w.state ? progressLabel(w.state) : tr("Unknown")) : w.state?.replaceAll("_", " ") ?? "unknown")} · v${w.revision}</small><small>${h(new Date(w.createdAt).toLocaleString(language()))}</small></div>`;
      item.append(
        action(tr("View work"), () => {
          openWork(w.roomId, w.workId);
        }),
      );
      list.append(item);
    }
    const actions = body.querySelector<HTMLElement>(".access-actions")!;
    actions.replaceChildren();
    if (r.nextCursor) actions.append(action(tr("Show more"), () => fetchPage(panel, openWork, r.nextCursor!)));
    actions.append(action(tr("Refresh history"), () => fetchPage(panel, openWork)));
  } catch (e) {
    if (!current()) return;
    body.textContent =
      e instanceof Error && e.message === "stale_cursor"
        ? tr("Access changed. Refresh to see the latest records.")
        : tr("This history could not be loaded.");
    body.append(action(tr("Refresh history"), () => fetchPage(panel, openWork)));
  } finally {
    if (current()) body.removeAttribute("aria-busy");
  }
}
function action(text: string, fn: () => void | Promise<void>) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "button secondary";
  btn.textContent = text;
  btn.onclick = (e) => {
    e.stopPropagation();
    btn.disabled = true;
    void fn();
  };
  return btn;
}
export function bindAccessHistory(root: HTMLElement, openWork: OpenWork) {
  root.addEventListener(
    "toggle",
    (event) => {
      const panel = event.target;
      if (!(panel instanceof HTMLDetailsElement) || !panel.dataset.historySubject) return;
      if (panel.open) void fetchPage(panel, openWork);
      else {
        loads.delete(panel);
        panel.querySelector("div")!.replaceChildren();
      }
    },
    true,
  );
  return (panel: HTMLDetailsElement) => {
    if (panel.open && root.contains(panel)) void fetchPage(panel, openWork);
  };
}
