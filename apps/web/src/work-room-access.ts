import type { RoomAccessResponse } from "@keelbay/core";
import { language, tr } from "./locale.js";
import { button, memberName } from "./work-controls.js";
import { session } from "./state.js";
import { escapeHtml as html } from "./format.js";

function autoPresetMarkup(accessData: RoomAccessResponse, saved: boolean) {
  const { auto, revision } = accessData;
  const zh = language() === "zh-CN";
  const eligible = auto.candidates.filter((c) => c.eligible);
  const initialDelegate =
    auto.delegateSessionId ??
    (auto.suggestedDelegate?.eligible ? auto.suggestedDelegate.sessionId : undefined) ??
    eligible[0]?.sessionId ??
    "";
  const statusLabel =
    auto.mode === "preset"
      ? zh ? "已开启" : "On"
      : auto.mode === "custom"
        ? zh ? "自定义" : "Custom"
        : zh ? "已关闭" : "Off";
  const reasonLabel = (code: string) => {
    const map: Record<string, [string, string]> = {
      reader_session: ["reader session", "只读会话"],
      read_only_member: ["read-only member", "只读成员"],
      not_writable: ["read-only", "不可写"],
      communication_disabled: ["receiving off", "通信已关闭"],
    };
    const pair = map[code];
    return pair ? (zh ? pair[1] : pair[0]) : code;
  };
  const customNames = auto.customDelegates.map((id) => {
    const alias = session(id)?.alias;
    return alias ? `${memberName(id)} (@${alias})` : memberName(id);
  });
  return `<form id="roomAutoPreset" class="work-step work-auto-preset" tabindex="-1">
    <input type="hidden" name="expectedRevision" value="${html(revision)}">
    <div class="work-row"><strong>${tr("Room Auto collaboration")}</strong><span class="work-tag" data-state="${auto.mode === "preset" ? "active" : auto.mode === "custom" ? "needs_recheck" : "paused"}">${html(statusLabel)}</span></div>
    ${
      auto.candidates.length
        ? `<label>${tr("Auto delegate")}<select name="delegate">${auto.candidates
            .map(
              (c) =>
                `<option value="${html(c.sessionId)}" ${c.sessionId === initialDelegate ? "selected" : ""} ${c.eligible ? "" : "disabled"}>${html(c.displayName)} · @${html(c.alias)}${c.isSuggested ? ` (${tr("Room lead")})` : ""}${!c.eligible ? ` — ${html(c.ineligibleReasons.map(reasonLabel).join(", "))}` : ""}</option>`,
            )
            .join("")}</select></label>`
        : `<p>${tr("No eligible member is available in this room.")}</p>`
    }
    <div class="work-auto-diff" data-auto-diff></div>
    <small class="work-auto-exclusions" data-auto-exclusions>${zh ? "不会授予验收权限，也不会自动同意 Codex 工具操作、授权调用外部模型或跨房间分享成果。" : "This does not grant Accept permission, approve Codex tools, authorize model calls or share results with other rooms."}</small>
    ${
      auto.mode === "custom"
        ? `<section class="decision-warning" data-auto-custom>
      <strong>${zh ? "已设置自定义权限" : "Custom room permissions active"}</strong>
      <p>${zh
        ? `当前已委派成员：${html(customNames.join("、"))}。开启自动协作预设会关闭其他成员的自动启动，并保留手动授予的验收权限。`
        : `Current delegates: ${html(customNames.join(", "))}. Applying the Auto preset turns off auto-start for other delegates while preserving manually granted Accept permissions.`}</p>
      <label class="work-auto-confirm"><input type="checkbox" name="confirmCustom"> ${tr("Replace custom room permissions with this Auto preset")}</label>
    </section>`
        : ""
    }
    ${
      auto.enabled
        ? `<small data-auto-disable-note>${(() => {
            const imp = auto.impact;
            if (imp) {
              return zh
                ? `仅统计此自动协作预设涉及的工作。关闭后，未派发自动步骤 ${imp.unsentAutoAttemptCount} 项将停止（可手动继续）；在途已发 ${imp.inFlightSentAttemptCount} 项、待签收 ${imp.awaitingAcceptanceCount} 项、已自动交付 ${imp.deliveredWorkCount} 项、已正式签收 ${imp.completedWorkCount} 项均不受影响。`
                : `For work affected by this preset only, ${imp.unsentAutoAttemptCount} unsent auto step(s) will stop (still manually runnable); ${imp.inFlightSentAttemptCount} in-flight, ${imp.awaitingAcceptanceCount} awaiting sign-off, ${imp.deliveredWorkCount} delivered, and ${imp.completedWorkCount} formally signed work(s) stay intact.`;
            }
            return zh
              ? `此预设影响的进行中工作：${auto.affectedActiveWorkCount} 项。关闭自动协作仅撤销预设新增的权限，正在执行、已交付和已验收的工作均不受影响。`
              : `Active work affected by this preset: ${auto.affectedActiveWorkCount}. Turning Auto off revokes only preset-added permissions; in-flight, delivered, and accepted works stay intact.`;
          })()}</small>`
        : ""
    }
    <div class="work-row">
      <button type="submit" name="autoAction" value="enable" class="button primary" ${auto.unavailableReason ? "disabled" : ""}>${auto.enabled ? tr("Save Auto settings") : tr("Enable Auto")}</button>
      ${auto.enabled || auto.mode === "custom" ? `<button type="submit" name="autoAction" value="disable" class="button secondary">${tr("Turn Auto off")}</button>` : ""}
      ${saved ? `<span role="status">${tr("Saved · No messages sent")}</span>` : ""}
    </div>
  </form>`;
}

export function renderRoomAccess(
  body: HTMLElement,
  roomId: string,
  accessData: RoomAccessResponse,
  helpers: { has(name: string): boolean; members(): string[]; options(): string; back(): string },
  focus?: string,
  saved = false,
) {
  const { has, members, options, back } = helpers;
  const { grants, codex, revision, historicalPresetWorks = {} } = accessData;
  const shares = accessData.shares as { source: { sessionId: string }; recipient: { sessionId: string } }[];
  const zh = language() === "zh-CN";
  body.innerHTML =
    `<aside role="alert" hidden class="decision-warning" data-access-room="${html(roomId)}" data-revision="${html(revision)}">
      ${zh ? "权限已在其他窗口更改。下方仍是旧设置，请重新加载后核对。重新加载会放弃未保存的更改。" : "Permissions changed in another window. These settings are out of date. Reload to review them and discard unsaved edits."}
      ${button("access", zh ? "重新加载权限" : "Reload permissions")}
    </aside>` +
    (has("work")
      ? back() +
        autoPresetMarkup(accessData, saved && focus === "auto") +
        `<h3>${zh ? "成员权限" : "Member permissions"}</h3><p>${tr("These permissions apply here only. Changes to delegation, automatic starts or acceptance require taking over existing work.")}</p>
        ${codex?.length ? `<p class='native-consent'>${tr("Codex can run authorized work tools without extra prompts in future turns here. Workers may submit their own result. Coordinators may use the actions you allow below. External actions still require approval.")}</p>` : ""}` +
        members().filter(
            (id) => (session(id)?.writable && session(id)?.enabled) || grants.some((g) => g.sessionId === id),
          )
          .map((id) => {
            const g = grants.find((g) => g.sessionId === id);
            const seat = codex?.find((c) => c.sessionId === id);
            const histCount = !g?.delegate ? (historicalPresetWorks[id] ?? 0) : 0;
            return `<form class="work-grant" data-member="${html(id)}" tabindex="-1"><input type="hidden" name="session" value="${html(id)}"><input type="hidden" name="expectedRevision" value="${html(revision)}">
        <strong>${html(memberName(id))}</strong>
        <div class="work-row"><label><input type="checkbox" name="delegate" ${g?.delegate ? "checked" : ""}> ${tr("Delegate")}</label>
        ${has("plan") || g?.auto ? `<label><input type="checkbox" name="auto" ${g?.auto ? "checked" : ""}> ${tr("Auto-start")}</label>` : ""}
        <label><input type="checkbox" name="accept" ${g?.accept ? "checked" : ""}> ${tr("Accept")}</label></div>
        <div class="work-row">${seat ? `<label><input type="checkbox" name="codex" value="${html(seat.revision)}" ${seat.enabled ? "checked" : ""}> ${tr("Allow Codex work tools without extra prompts")}</label>` : ""}
        <button type="submit" class="button secondary" disabled>${tr("Apply")}</button></div>
        ${
          histCount > 0
            ? `<div class="work-row work-grant-historical"><small>${
                zh
                  ? `此前通过自动协作预设产生的 ${histCount} 项历史工作仍保留有效状态。`
                  : `${histCount} historical work item(s) from an earlier Auto preset remain intact.`
              }</small><button type="button" class="button secondary" data-work="revoke-historical" value="${html(id)}">${tr("Revoke historical work support")}</button></div>`
            : ""
        }
        ${saved && id === focus ? `<span role="status">${tr("Saved · No messages sent")}</span>` : ""}</form>`;
          })
          .join("")
      : "") +
    (has("context")
      ? `<h3>${tr("Native history")}</h3>
    <p>${zh ? "指定成员可以搜索并阅读该会话近期同步及今后的记录，包括私人内容。之后补录的旧记录仍为私有。" : "The recipient can search recent synced messages and future entries, including private material. Older records imported later stay private."}</p>
    ${shares.map((s) => `<div class="work-row">${html(memberName(s.source.sessionId))} → ${html(memberName(s.recipient.sessionId))} ${button("revoke", tr("Revoke"), false, JSON.stringify([s.source.sessionId, s.recipient.sessionId]))}</div>`).join("")}
    ${
      members().filter((id) => session(id)?.writable && session(id)?.enabled).length > 1
        ? `<form id="workShare" class="work-row"><label>${tr("Source")}<select name="source">${options()}</select></label>
      <label>${tr("Recipient")}<select name="recipient">${options()}</select></label><button class="button secondary">${tr("Share history")}</button></form>`
        : ""
    }`
      : "");
  const presetForm = body.querySelector<HTMLFormElement>("#roomAutoPreset");
  if (presetForm) {
    const delegateSelect = presetForm.querySelector<HTMLSelectElement>('select[name="delegate"]');
    const diffEl = presetForm.querySelector<HTMLElement>("[data-auto-diff]")!;
    const updateDiff = () => {
      const zh = language() === "zh-CN";
      const targetId = delegateSelect?.value ?? "";
      if (!targetId) {
        if (!accessData.auto.candidates.length) {
          diffEl.textContent = "";
          diffEl.hidden = true;
        } else {
          diffEl.hidden = false;
          diffEl.textContent = tr("No eligible member is available in this room.");
        }
        return;
      }
      diffEl.hidden = false;
      const cand = accessData.auto.candidates.find((c) => c.sessionId === targetId);
      const existing = grants.find((g) => g.sessionId === targetId);
      const name = cand ? `${cand.displayName} (@${cand.alias})` : memberName(targetId);
      const adds: string[] = [];
      const kept: string[] = [];
      if (existing?.delegate) kept.push(tr("Delegate"));
      else adds.push(tr("Delegate"));
      if (existing?.auto) kept.push(tr("Auto-start"));
      else adds.push(tr("Auto-start"));
      const parts: string[] = [];
      if (adds.length) {
        parts.push(zh ? `将为 ${name} 新增授予：${adds.join(" + ")}` : `Will grant ${name}: ${adds.join(" + ")}`);
      } else {
        parts.push(zh ? `${name} 已具备委派与自动启动权限` : `${name} already has Delegate + Auto-start`);
      }
      if (kept.length && adds.length) {
        parts.push(zh ? `（已有：${kept.join("、")}）` : `(already held: ${kept.join(", ")})`);
      }
      if (accessData.auto.delegateSessionId && accessData.auto.delegateSessionId !== targetId) {
        const prevName = memberName(accessData.auto.delegateSessionId);
        parts.push(zh ? `；将撤销此前预设赋予 ${prevName} 的增量权限` : `; preset-added permissions on ${prevName} will be rolled back`);
      }
      diffEl.textContent = parts.join(" ");
    };
    if (delegateSelect) delegateSelect.onchange = updateDiff;
    const confirmCb = presetForm.querySelector<HTMLInputElement>('input[name="confirmCustom"]');
    if (confirmCb) confirmCb.onchange = () => confirmCb.setCustomValidity("");
    presetForm.oninput = () => presetForm.querySelector("[role=status]")?.remove();
    updateDiff();
    if (focus === "auto") {
      requestAnimationFrame(() => {
        if (!presetForm.isConnected || document.getElementById("workError")?.textContent) return;
        presetForm.focus({ preventScroll: true });
        presetForm.scrollIntoView({ block: "start" });
      });
    }
  }
  const recipient = body.querySelector<HTMLSelectElement>("[name=recipient]");
  if (recipient && recipient.options.length > 1) recipient.selectedIndex = 1;
  for (const form of body.querySelectorAll<HTMLFormElement>(".work-grant")) {
    const delegate = form.querySelector<HTMLInputElement>("[name=delegate]")!;
    const applyBtn = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    const boxes = [...form.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
    const initial = new Map(boxes.map((b) => [b.name, b.checked]));
    const sync = () => {
      for (const field of form.querySelectorAll<HTMLInputElement>("[name=auto], [name=accept]")) {
        field.disabled = !delegate.checked;
        if (field.disabled) field.checked = false;
      }
      const dirty = boxes.some((b) => b.checked !== initial.get(b.name));
      if (applyBtn) applyBtn.disabled = !dirty;
    };
    form.onchange = sync;
    form.oninput = () => {
      form.querySelector("[role=status]")?.remove();
      sync();
    };
    sync();
    if (form.dataset.member === focus)
      requestAnimationFrame(() => {
        if (!form.isConnected || document.getElementById("workError")?.textContent) return;
        form.focus({ preventScroll: true });
        form.scrollIntoView({ block: "center" });
      });
  }
}

// Display stale state without replacing the user's unsaved edits. The server
// still rejects a stale submission, including changes made before this event.
export function syncRoomAccess(rooms: import("@keelbay/core").RoomAutoSummary | undefined) {
  const alert = document.querySelector<HTMLElement>("#workBody [data-access-room]");
  if (!alert || !rooms) return;
  alert.hidden = rooms[alert.dataset.accessRoom!]?.revision === alert.dataset.revision;
}
