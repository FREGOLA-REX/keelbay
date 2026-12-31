import { WORK_SOURCE_LIMIT } from "@keelbay/core";
import { escapeHtml as h } from "./format.js";
import { language } from "./locale.js";
import { model } from "./state.js";

type Post = { messageId: string; revision: number; artifactId?: string };
export type Source = Post | { releaseId: string };
const same = (a: Post, b: Post) => a.messageId === b.messageId && a.artifactId === b.artifactId;

/** Pin each option to the post shown, even if a refresh arrives before submit. */
export function assignmentInputs(form: HTMLFormElement, roomId: string, bound: Source[] = []) {
  const zh = language() === "zh-CN";
  const local = form.querySelector<HTMLInputElement>("[name=local]")!;
  const confirm = form.querySelector<HTMLInputElement>("[name=requireOwnerAcceptance]")!;
  let requested = local.checked && confirm.checked;
  function syncApproval() {
    confirm.disabled = !local.checked;
    confirm.checked = !local.checked || requested;
  }
  local.addEventListener("change", syncApproval);
  confirm.addEventListener("change", () => { requested = confirm.checked; });
  syncApproval();

  const choices: { source: Source; label: string; selected: boolean; changed?: boolean }[] = [];
  for (const post of model().messages.slice().reverse()) {
    if (post.conversationId !== roomId || post.assignment || post.approvalBlocked) continue;
    const source = { messageId: post.id, revision: post.revision };
    if (post.text.trim() && !post.sourceClipped) choices.push({ source, label: post.text.trim(), selected: false });
    for (const file of post.artifacts) choices.push({
      source: { ...source, artifactId: file.id }, label: file.originalName + " · v" + file.version, selected: false,
    });
  }
  // The order of existing input slots is significant to the assignee.
  const pinned = bound.map(prior => {
    const index = "messageId" in prior ? choices.findIndex(row =>
      "messageId" in row.source && same(row.source, prior)) : -1;
    if (index !== -1) {
      const row = choices.splice(index, 1)[0]!;
      row.selected = true;
      row.changed = "messageId" in row.source && "messageId" in prior && row.source.revision !== prior.revision;
      return row;
    }
    return { source: prior, selected: true,
      label: "releaseId" in prior ? (zh ? "已绑定的共享成果" : "Bound shared result")
        : (zh ? "原绑定消息" : "Bound message") + " · v" + prior.revision,
    };
  });
  choices.unshift(...pinned);
  const panel = form.querySelector<HTMLElement>("[data-assignment-inputs]")!;
  if (!choices.length) return () => undefined;
  const changed = choices.some(c => c.changed);
  panel.innerHTML = `<details ${changed ? "open" : ""}><summary>${zh ? "输入资料" : "Inputs"} · <span></span></summary>
    <small>${zh ? "从已加载的房间消息中选择正文或附件。" : "Choose text or files from loaded room messages."}</small>
    <div class="assignment-sources">${choices.map(({ source, label, selected, changed }, i) =>
      `<label><input name="inputSource" type="checkbox" value="${i}" ${selected ? "checked" : ""}>
        <span>${changed ? `<strong>${zh ? "已更新" : "Updated"} · </strong>` : ""}${h(label)}${"messageId" in source ? `<small>${zh ? "消息" : "Message"} v${source.revision}</small>` : ""}</span></label>`).join("")}</div>
    ${changed ? `<label><input data-verify-changes type="checkbox" required>
      ${zh ? "我已核对更新后的输入资料" : "I checked the updated inputs"}</label>` : ""}</details>`;
  const checked = () => Array.from(panel.querySelectorAll<HTMLInputElement>("[name=inputSource]:checked"));
  const update = () => {
    const count = checked().length;
    panel.querySelector("summary span")!.textContent = String(count);
    const check = panel.querySelector<HTMLInputElement>("[data-verify-changes]");
    if (check) {
      check.disabled = !checked().some(input => choices[Number(input.value)]!.changed);
      check.parentElement!.hidden = check.disabled;
      if (check.disabled) check.checked = false;
      check.oninvalid = () => { panel.querySelector("details")!.open = true; };
    }
    for (const item of panel.querySelectorAll<HTMLInputElement>("[name=inputSource]"))
      item.disabled = !item.checked && count >= WORK_SOURCE_LIMIT;
  };
  update();
  panel.onchange = e => {
    const check = panel.querySelector<HTMLInputElement>("[data-verify-changes]");
    if (check && e.target !== check) check.checked = false;
    update();
  };
  return () => {
    const selected = checked().map(input => choices[Number(input.value)]!.source);
    return selected.length ? selected : undefined;
  };
}
