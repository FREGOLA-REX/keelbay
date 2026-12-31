import { language, tr } from "./locale.js";
import { $, reasonLabels, reasonShort, deliveryStateLabels, type VSession, type VDelivery, ui, model, session, room } from "./state.js";

export {
  clipAtCleanBoundary,
  formatObjectivePreview,
  formatProseConclusion,
  formatReadableExcerpt,
  parseStructuredJsonConclusion,
  type ObjectivePreviewResult,
  type ParsedJsonConclusion,
  type ProsePreviewResult,
  type StructuredSummaryRow,
} from "./delivery-conclusion.js";

export function escapeHtml(value: unknown) {
  return String(value).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
}

let toastTimer = 0;
export function dismissToast() {
  clearTimeout(toastTimer);
  const el = $("toast");
  el.classList.remove("visible", "actionable", "error");
  el.replaceChildren();
}
export function toast(message: string, tone: "" | "error" = "", action?: { label: string; run: () => void }) {
  if (!ui.connected && !$("offline").hidden && !$("connectOwner").hidden) return;
  const el = $("toast");
  el.textContent = message;
  if (action) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "toast-action";
    button.textContent = action.label;
    button.addEventListener("click", () => {
      dismissToast();
      action.run();
    });
    el.append(button);
  }
  el.classList.toggle("error", tone === "error");
  el.classList.toggle("actionable", Boolean(action));
  el.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(dismissToast, action ? 7000 : 3500);
}

export function autoDelegate(roomId: string) {
  const auto = ui.snapshot?.roomAuto?.[roomId];
  return auto?.mode === "preset" && auto.enabled && auto.delegateSessionId ? session(auto.delegateSessionId) : undefined;
}

export function memberBadge(item: VSession, roomId = ui.roomId) {
  const current = room(roomId);
  return current.mode === "coordinator" && current.coordinator === item.id ? tr("Lead") : "";
}
export const sessionLabel = (item: VSession) => item.sameName ? `@${item.alias} · ${item.name}` : item.name;

/** Shared plain-text Markdown scrubber for collapsed previews & Ask Aside excerpts (`ux-polish`). */
export function stripPlainMarkdown(raw?: string): string {
  if (!raw) return "";
  return raw
    .replace(/\|[^|\n]*\|(?:[^|\n]*\|)*/g, " ")
    .replace(/(?:^|\s)#{1,6}\s+/gu, " ")
    .replace(/\*\*([^*\n]+)\*\*/gu, "$1")
    .replace(/__([^_\n]+)__/gu, "$1")
    .replace(/`([^`\n]+)`/gu, "$1")
    .replace(/\s+/gu, " ")
    .trim();
}

function resolveSenderSession(id: string): { label?: string; session?: VSession; systemLabel?: string } {
  if (id === "system" || id === "keelbay" || id === "work" || id.startsWith("module_")) {
    return { systemLabel: language() === "zh-CN" ? "系统通知" : "System" };
  }
  // vis-check: Message `senderId` may be a `participantId` (`p_...`) as well as a `sessionId` (`s_...`).
  const m = model();
  const resolvedId = m.sessionByParticipant.get(id) ?? id;
  if (resolvedId === "user") return { label: tr("You") };
  const current = session(resolvedId);
  if (current) return { session: current };
  const archived = m.archived.find((x) => x.id === resolvedId);
  if (archived) return { label: archived.name };
  const snapSession = ui.snapshot?.sessions.find((x) => x.id === resolvedId);
  if (snapSession) return { label: snapSession.displayName || snapSession.alias || resolvedId };
  return {};
}

export function senderName(id: string) {
  if (id === "user") return tr("You");
  const resolved = resolveSenderSession(id);
  if (resolved.session) return sessionLabel(resolved.session);
  if (resolved.label) return resolved.label;
  if (resolved.systemLabel) return resolved.systemLabel;
  return tr("Unknown session");
}
/** HTML variant of `senderName` that isolates `@alias` handles in RTL contexts (`ux-check`). */
export function senderNameHtml(id: string) {
  if (id === "user") return escapeHtml(tr("You"));
  const resolved = resolveSenderSession(id);
  if (resolved.session) {
    return resolved.session.sameName
      ? `<span class="handle-token" dir="ltr">@${escapeHtml(resolved.session.alias)}</span> · ${escapeHtml(resolved.session.name)}`
      : escapeHtml(resolved.session.name);
  }
  if (resolved.label) return escapeHtml(resolved.label);
  if (resolved.systemLabel) return escapeHtml(resolved.systemLabel);
  return escapeHtml(tr("Unknown session"));
}
export const statusFor = (item: VSession) => (item.enabled ? item.execution : "disabled");
export const queueFor = (id: string) =>
  model().deliveries.filter((d) => d.recipient === id && (d.state === "queued" || d.state === "held"));
export const timeLabel = (t: number) =>
  new Date(t).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
export function sinceLabel(t: number) {
  const minutes = Math.round((Date.now() - t) / 60_000);
  if (minutes < 1) return tr("just now");
  if (minutes < 60) return language() === "zh-CN" ? `${minutes} 分钟前` : `${minutes} min ago`;
  if (minutes < 24 * 60) return language() === "zh-CN" ? `${Math.round(minutes / 60)} 小时前` : `${Math.round(minutes / 60)} h ago`;
  return new Date(t).toLocaleDateString(language() === "zh-CN" ? "zh-CN" : "en-GB", { day: "numeric", month: "short" });
}
export const providerGlyph = (provider?: string) =>
  !provider ? "K" : provider === "Codex" ? "C›" : provider === "Claude" ? "✳" : provider[0]!;
export const initial = (item?: VSession) => (!item ? "K" : providerGlyph(item.provider));
/** "1 member", "3 members"; pass the plural when it is not just word + "s". */
const units: Record<string, string> = {
  member: "位成员", message: "条消息", item: "项", "active or offered handoff": "份进行中或待领取的交接",
  record: "条记录", gap: "处缺口", source: "个来源", session: "个会话",
};
export const plural = (n: number, one: string, many = `${one}s`) =>
  language() === "zh-CN" && units[one] ? `${n} ${units[one]}` : `${n} ${n === 1 ? one : many}`;
export function modeLabel(mode: string) {
  return (
    { mentions: tr("@ mentions only"), coordinator: tr("Coordinator · the lead dispatches first"), swarm: tr("Open floor · whoever is @-mentioned replies"), manual: tr("Manual · logged, nobody is woken") } as Record<string, string>
  )[mode] ?? mode;
}

/** Seconds until `at`, rendered live by the countdown ticker. */
function countdownMarkup(at?: number) {
  if (!at) return tr("awaiting a budget check");
  return `<span class="countdown" data-countdown="${at}">${countdownText(at)}</span>`;
}
export function countdownText(at: number) {
  const left = Math.ceil((at - Date.now()) / 1000);
  if (left <= 0) return tr("awaiting a budget check");
  return language() === "zh-CN" ? `还需 ${left} 秒才可重试` : `eligible in ${left}s`;
}

/** Writer-busy (and healed historical Failed) should never read as a permanent graveyard. */
export function isWriterBusyDelivery(d: Pick<VDelivery, "reason" | "detail" | "state">) {
  if (d.reason === "attached") return true;
  const blob = `${d.reason} ${d.detail ?? ""}`;
  return /active writer|already has an active writer/i.test(blob);
}

/** Chip / board label for a delivery, with writer-busy mapped to Held language. */
export function deliveryChipLabel(d: VDelivery) {
  if (d.ack) return tr("Read");
  if (d.confirmed) return tr("In native record");
  if (d.receipt?.proofLevel === "enqueued") return tr("Queued in Codex");
  if (d.receipt?.proofLevel === "written") return tr("In file inbox");
  if (d.state === "submitted") return !d.ack && d.tracksRead ? tr("Delivered · unread") : tr("Delivered");
  if (isWriterBusyDelivery(d)) return d.state === "cancelled" ? tr("Cancelled") : reasonShort.attached!;
  if (d.state === "failed") return tr("Failed");
  if (d.state === "cancelled") return tr("Cancelled");
  return reasonShort[d.reason] ?? deliveryStateLabels[d.state] ?? d.state;
}

/** Why a delivery is waiting, plus when it will move again if that is known. */
export function waitMarkup(d: VDelivery) {
  if (isWriterBusyDelivery(d)) {
    if (d.state === "cancelled") return tr("Cancelled while another app was using this conversation.");
    return escapeHtml(reasonLabels.attached);
  }
  if (d.state === "uncertain") return tr("Checking delivery. Keelbay won’t resend this message automatically.");
  // Prefer the adapter's concrete detail (e.g. writer lock) over the generic reason label.
  const label = d.detail?.trim()
    ? d.detail.trim()
    : (reasonLabels[d.reason] ?? tr("Waiting to deliver"));
  return `${escapeHtml(label)}${d.reason === "budget" ? ` · ${countdownMarkup(d.nextAttemptAt)}` : ""}`;
}

/** Use the document parser only when markup or mention chips are present.
 * Plain text renders immediately and remains readable if the chunk fails. */
export function richText(text:string,chat=true){
  const source=escapeHtml(text);
  const markup=/(^|\n) {0,3}(?:#{1,6}\s|[*+-]\s|\d+\.\s|>|~~~)|[`*_~]|\]\(|https?:\/\/|\|.*\||^---/im;
  if(text.length>65536||(!markup.test(text)&&!(chat&&text.includes("@"))))return source;
  return `<div data-prose="${chat?"chat":"work"}">${source}</div>`;
}
export async function enhanceProse(root:HTMLElement){
  const items=[...root.querySelectorAll<HTMLElement>("[data-prose]")];
  if(!items.length)return;
  try{
    const {paintProse}=await import("./viewer/prose.js");
    const follow=root.id==="messages" && root.scrollHeight-root.scrollTop-root.clientHeight<60;
    for(const el of items)if(el.isConnected&&el.hasAttribute("data-prose")){
      try{paintProse(el);}catch{/* Keep the escaped original. */}
    }
    if(follow)root.scrollTop=root.scrollHeight;
  }catch{/* Offline readers can always see the original. */}
}

export function sparkline(values: number[]) {
  if (values.length < 2) return "";
  const width = 120;
  const height = 22;
  const max = Math.max(1, ...values);
  const step = width / (values.length - 1);
  const points = values.map((v, i) => [i * step, height - 2 - (v / max) * (height - 5)] as const);
  const line = points.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const last = points.at(-1);
  if (!last) return "";
  const [lx, ly] = last;
  return `<span class="pulse-wrap"><svg class="pulse-line" viewBox="0 0 ${width} ${height}" aria-hidden="true"><defs><linearGradient id="pulseFill" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#d9a074" stop-opacity=".28"/><stop offset="1" stop-color="#d9a074" stop-opacity="0"/></linearGradient></defs><path d="${line} L${width},${height} L0,${height} Z" fill="url(#pulseFill)"/><path d="${line}" fill="none" stroke="#c98a5e" stroke-width="1.2" stroke-linejoin="round"/></svg><i class="pulse-tip" style="left:${((lx / width) * 100).toFixed(1)}%;top:${((ly / height) * 100).toFixed(1)}%"></i></span>`;
}

export function formatBytes(size: number) {
  return size < 1024 ? `${size} B` : `${(size / 1024).toFixed(1)} KiB`;
}

// Keep last rendered markup strictly in a WeakMap (never in DOM `dataset.html`) so
// sensitive/revoked content is never duplicated onto DOM attributes (`dom-hygiene`).
const htmlCache = new WeakMap<HTMLElement, string>();

/** Replace markup only when it changed, so entrance animations play once per real change. */
export function setHtml(el: HTMLElement, html: string) {
  if (html === "") {
    htmlCache.delete(el);
    if (el.innerHTML !== "") el.replaceChildren();
    return;
  }
  if (htmlCache.get(el) === html) return;
  htmlCache.set(el, html);
  el.innerHTML = html;
}

export function clearHtmlCache(el: HTMLElement) {
  htmlCache.delete(el);
}

export function historyLabel(scope: import("@keelbay/core").Membership["historyScope"]) {
  const zh = language() === "zh-CN";
  return scope === "full" ? (zh ? "可读全部历史" : "Full history")
    : scope === "since_join" ? (zh ? "仅可读加入后的历史" : "History since joining")
    : (zh ? "未开放历史" : "No history access");
}
