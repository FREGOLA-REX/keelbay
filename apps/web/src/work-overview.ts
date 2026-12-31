import { api } from "./api.js";
import type { WorkAnchors, WorkGroup, WorkOverview, WorkPage, WorkSummary } from "@keelbay/core";
import { decisionLabel } from "./acceptance.js";
import { escapeHtml as h, plural, sinceLabel } from "./format.js";
import { labels, language, tr } from "./locale.js";
import { model, session } from "./state.js";
import { stepCount, workProgressLabel } from "./work-progress.js";

const attention = labels<NonNullable<WorkSummary["userDecision"]>>({
  answer: "Answer question",
  release: "Approve action",
  review: "Review result",
  accept: "Review for acceptance",
  takeover: "Take over work",
  submission: "Check native approval",
  signIn: "Check native sign-in",
  missing: "Check missing result",
  verify: "Verify build report",
  access: "Check access",
  start: "Confirm start",
  limits: "Review room limits",
});
export function workAction(w: Pick<WorkSummary, "userDecision">) {
  return w.userDecision && attention[w.userDecision];
}

const headings = labels<WorkGroup>({
  decisions: "Needs you",
  delivered: "Result received",
  ongoing: "Ongoing work",
  coordinator: "Coordinator review",
  blocked: "Blocked work",
  paused: "Paused work",
  affected: "Results to recheck",
  previous: "Previous work",
});
const groupHeading = (key: WorkGroup) =>
  key === "delivered" ? (language() === "zh-CN" ? "已交付" : "Delivered") : headings[key];

function owner({ owner: id, ownerCurrent }: WorkSummary) {
  if (id === "user") return tr("You");
  const alias = ownerCurrent && session(id)?.alias;
  return alias ? "@" + alias : tr("Previous session");
}

export function activitySummary(board: WorkOverview) {
  const count = board.decisions?.total;
  const zh = language() === "zh-CN";
  if (count) return zh ? `有 ${count} 项需要你处理。` : plural(count, "item") + (count === 1 ? " needs" : " need") + " your attention.";
  const counts: [WorkGroup, string][] = [
    ["delivered", zh ? "已交付" : "Delivered"],
    ["ongoing", tr("In progress")], ["coordinator", tr("Coordinator review")],
    ["blocked", tr("Blocked")], ["paused", tr("Paused")],
    ["affected", tr("To recheck")],
  ];
  return counts.flatMap(([key, label]) => {
    const n = board[key]?.total;
    return n ? [zh ? `${n} 项${label}` : `${n} ${label.toLowerCase()}`] : [];
  }).join(" · ") || tr("No decisions waiting.");
}

function workRow(w: WorkSummary, group: WorkGroup, room: boolean) {
  const zh = language() === "zh-CN";
  const status = w.state === "awaiting_acceptance" ? tr("Coordinator review") : workProgressLabel(w.state);
  const warning = decisionLabel(w.lastAcceptance);
  const label = workAction(w) ?? (group === "affected" ? warning : undefined) ?? status;
  const previous = warning && w.lastAcceptanceRevision !== w.revision;
  const info = [
    !room && (model().rooms.find(r => r.id === w.roomId)?.label ?? tr("Previous room")),
    owner(w),
    (w.revision > 1 || group === "affected") && tr("Revision") + " " + w.revision,
    group !== "affected" && !(w.state === "delivered" && w.steps.length === 1) && stepCount(w.steps),
  ].filter(Boolean).join(" · ");
  const when = w.updatedAt ? ` <time datetime="${h(w.updatedAt)}">· ${h(sinceLabel(Date.parse(w.updatedAt)))}</time>` : "";
  const notice = warning && warning !== label
    ? `<small class="work-prior">${previous ? tr("Revision") + " " + w.lastAcceptanceRevision + " · " : ""}${h(warning)}</small>`
    : "";
  const verified = Boolean(w.verification?.independentReviewPassed || w.verification?.state === "passed");
  const badges = [
    w.unreadDelivery ? `<span class="work-unread-pill" data-unread-delivery>${zh ? "未读" : "New"}</span>` : "",
    verified ? `<span class="work-verified-badge" data-verified="true">${tr("Verified")}</span>` : "",
  ].filter(Boolean).join(" ");
  const pending = group === "decisions" || group === "affected" || group === "blocked";
  const markClass = pending ? "pending" : w.state === "completed" ? "done" : w.state === "delivered" ? "delivered" : "";
  const target = room ? `data-work="open" value="${h(w.workId)}"` : `data-show-work="${h(w.workId)}" data-origin="${h(w.roomId)}"`;
  return `<button type="button" class="${room ? "work-entry" : "home-task"}" ${target}>
    ${room ? "" : `<span class="home-mark ${markClass}"></span>`}
    <span class="home-title"><strong>${h(w.objective)}</strong><small>${h(info)}${when}</small>${notice}</span>
    <span class="home-state">${h(label)}${badges ? " " + badges : ""}</span><span aria-hidden="true">›</span>
  </button>`;
}

function pager(key: WorkGroup, page: WorkPage) {
  if (!page.next && !page.previous) return "";
  const jump = (name: string, label: string, anchor?: string) =>
    `<button type="button" data-work-page="${key}" value="${h(anchor ?? "")}" aria-label="${h(label)}" title="${h(label)}" ${anchor === undefined ? "disabled" : ""}>${name}</button>`;
  return `<nav class="work-pages" aria-label="${h(groupHeading(key))}">
    ${jump("«", tr("First page"), page.previous ? "" : undefined)}${jump("‹", tr("Previous page"), page.previous)}
    <span role="status">${page.offset + 1}–${page.offset + page.entries.length} / ${page.total}</span>
    ${jump("›", tr("Next page"), page.next)}${jump("»", tr("Last page"), page.last)}
  </nav>`;
}

export function workSections(board: WorkOverview, mode: "home" | "room" | "previous") {
  return (Object.keys(headings) as WorkGroup[]).map(key => {
    const page = board[key];
    if (!page || (mode !== "room" && (key === "previous") !== (mode === "previous"))) return "";
    const content = pager(key, page) + page.entries.map(row => workRow(row, key, mode === "room")).join("");
    const anchor = page.offset ? page.entries[0]!.workId : "";
    const collapsed = mode === "previous";
    return `<section class="${mode === "room" ? "room-work" : "home-section"}" data-work-group="${key}" data-anchor="${h(anchor)}">
      <header><h2>${h(groupHeading(key))}</h2>${collapsed ? "" : `<span class="muted">${page.total}</span>`}</header>
      ${collapsed ? `<details><summary data-work-history>${plural(page.total, "item")}</summary>${content}</details>` : content}
    </section>`;
  }).join("");
}

export function workAnchors(root: HTMLElement, move?: HTMLButtonElement): WorkAnchors {
  const anchors: WorkAnchors = {};
  for (const group of root.querySelectorAll<HTMLElement>("[data-work-group]")) {
    const key = group.dataset.workGroup as WorkGroup;
    const id = move?.dataset.workPage === key ? move.value : group.dataset.anchor;
    if (id) anchors[key] = id;
  }
  return anchors;
}

export function focusWorkPage(root: HTMLElement, key: string) {
  const first = root.querySelector<HTMLButtonElement>(`[data-work-group="${key}"] :is(.home-task,.work-entry)`);
  if (!first) return;
  first.focus({ preventScroll: true });
  first.closest("section")!.scrollIntoView({ block: "start" });
}

export async function roomWork(roomId: string, anchors: WorkAnchors) {
  const board = await api.tool<WorkOverview>("work_overview", { roomId, anchors });
  return workSections(board, "room") ||
    `<section class="work-empty"><strong>${tr("No tracked work yet")}</strong><p>${tr("Describe the outcome in the room. When a member delegates work, its progress and results will appear here.")}</p></section>`;
}

// An automatic refresh must not cover a detail, replace a working
// control, or write an older response into a different room's list.
let refreshing = false;
let queued = false;
export function syncRoomWork() {
  const root = document.querySelector<HTMLElement>("#deliveryView:not([hidden]) #deliveryInlineUtility:not([hidden]):not([inert]) [data-work-list]");
  if (!root) return;
  if (refreshing) {
    queued = true;
    return;
  }
  refreshing = true;
  const current = () => root.closest("#deliveryView:not([hidden]) #deliveryInlineUtility:not([hidden]):not([inert])");
  void roomWork(root.dataset.workList!, workAnchors(root)).then(html => {
    if (!current()) return;
    const next = document.createElement("div");
    next.innerHTML = html;
    if (root.innerHTML === next.innerHTML) return;
    const before = document.activeElement;
    const focus = before instanceof HTMLButtonElement && root.contains(before) ? before : undefined;
    root.replaceChildren(...next.childNodes);
    if (focus) {
      const match = Array.from(root.querySelectorAll("button")).find(b =>
        b.value === focus.value && b.dataset.workPage === focus.dataset.workPage && b.title === focus.title);
      match?.focus({ preventScroll: true });
    }
  }).catch(() => {
    if (current()) root.textContent = tr("The workspace could not be refreshed.");
  }).finally(() => {
    refreshing = false;
    if (queued) {
      queued = false;
      syncRoomWork();
    }
  });
}
