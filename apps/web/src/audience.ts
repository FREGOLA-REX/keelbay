import type { RoomAudience } from "@keelbay/core";
import { $, room, ui } from "./state.js";
import { language } from "./locale.js";
import { editDraft } from "./drafts.js";

const zh = () => language() === "zh-CN";
type Reader = RoomAudience["readers"][number];

export function audience(id: string) {
  return ui.snapshot?.roomAudiences?.[id];
}

function names(readers: Reader[], full = false) {
  return readers.map(r => full ? r.name + " (@" + r.alias + ")" : "@" + r.alias).join(zh() ? "、" : ", ");
}

export function visibleTo(view: RoomAudience | undefined, full = false) {
  if (!view) return zh() ? "正在核对可见范围" : "Checking readers";
  const n = view.readers.length;
  if (!n) return zh() ? "当前无其他历史读者" : "No other current history readers";
  return (zh() ? "房间记录可见 · " : "Room history · ") + names(full ? view.readers : view.readers.slice(0, 2), full) +
    (!full && n > 2 ? (zh() ? " 等 " + n + " 位" : " +" + (n - 2)) : "");
}

export function audienceDetails() {
  const current = room();
  return [current.marker, current.name, visibleTo(audience(current.id), true)].filter(Boolean).join(" · ");
}

function delta(before: RoomAudience, now: RoomAudience) {
  const previous = new Map(before.readers.map(r => [r.id, r]));
  const added = now.readers.filter(r => !previous.has(r.id));
  const removed = before.readers.filter(r => !now.readers.some(a => a.id === r.id));
  const changed = now.readers.filter(r => {
    const old = previous.get(r.id);
    return old && (old.bindingEpoch !== r.bindingEpoch || old.membershipEpoch !== r.membershipEpoch);
  });
  return [
    added.length && (zh() ? "新增读者 " : "New readers ") + names(added, true),
    removed.length && (zh() ? "不再可读 " : "Removed ") + names(removed, true),
    changed.length && (zh() ? "身份或成员资格变化 " : "Identity or membership changed ") + names(changed, true),
  ].filter(Boolean).join(" · ");
}

/** A snapshot refresh must never approve an audience change on behalf of the sender. */
export function reviewAudience() {
  const box = $("audienceChange");
  const current = ui.selection.kind === "room" ? audience(ui.roomId) : undefined;
  const draft = editDraft();
  const before = draft.reviewed;
  box.hidden = !current || !before || current.revision === before.revision;
  if (!current || !before || box.hidden) {
    delete box.dataset.key;
    box.replaceChildren();
    return;
  }
  const key = ui.roomId + before.revision + current.revision + language();
  if (box.firstChild && box.dataset.key === key) return;
  const explanation = document.createElement("span");
  explanation.textContent = delta(before, current) + (zh() ? "。请确认后再发送。" : ". Review before sending.");
  const confirm = document.createElement("button");
  confirm.type = "button";
  confirm.className = "button secondary";
  confirm.textContent = zh() ? "确认可见范围" : "Confirm readers";
  confirm.onclick = () => {
    if (draft !== editDraft() || draft.sending || current.revision !== audience(ui.roomId)?.revision) return;
    draft.reviewed = current;
    reviewAudience();
    $("messageInput").focus();
  };
  box.dataset.key = key;
  box.replaceChildren(explanation, confirm);
}

export function sendAudienceReady() {
  if (ui.selection.kind !== "room") return true;
  reviewAudience();
  const issue = $("audienceChange");
  if (!issue.hidden) issue.querySelector("button")?.focus();
  return issue.hidden && !!audience(ui.roomId);
}
