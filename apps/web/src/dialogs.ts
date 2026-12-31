import { copyText, resetCopy } from "./viewer/copy.js";
import { turnLimits } from "./native-status.js";
import { appendOriginal } from "./original-text.js";
import { language, tr } from "./locale.js";
import { BUDGETS, TUNABLE_BUDGETS, inBudgetRange, PolicyFrontmatterError, parsePolicyDocument } from "@keelbay/core";
import type { ContextSnapshot, ParsedPolicyDocument } from "@keelbay/core";
import { api } from "./api.js";
import { $, ui, model, session, room } from "./state.js";
import { escapeHtml, toast, modeLabel, formatBytes, setHtml } from "./format.js";
import { localizeErrorMessage } from "./error-messages.js";
import { act } from "./data.js";
import { ensureRightPaneShell, openQueryPreviewPane } from "./workbench-reader.js";

// Labels belong to this view only. Never rewrite the compiled query or policy.
function layerName(label: string) {
  const names: Record<string, string> = {
    "Global KEELBAY.md": "全局约定 KEELBAY.md", Workspace: "工作区",
    "Execution policy": "执行规则", "Room collaboration.md": "房间约定 collaboration.md",
    "Original message": "原始消息", Artifacts: "附件", "How to reply": "回复方式",
  };
  return escapeHtml(language() === "zh-CN" ? names[label] ?? label : label);
}

export type SnapshotPreviewOptions = {
  eyebrow?: string;
  notifiedText?: string;
  materialsText?: string;
  footerText?: string;
  expandRaw?: boolean;
};

export function showSnapshot(
  snapshot: ContextSnapshot | undefined,
  title: string,
  description: string,
  multiple = false,
  draft?: string,
  opts: SnapshotPreviewOptions = {},
) {
  ensureRightPaneShell();
  const zh = language() === "zh-CN";
  const picker = $("queryRecipient") as HTMLSelectElement;
  picker.hidden = !multiple;
  picker.disabled = false;
  if (!multiple) picker.onchange = null;
  const isDraftPreview = draft !== undefined;
  const eyebrow = document.getElementById("queryEyebrow");
  if (eyebrow) {
    eyebrow.textContent = opts.eyebrow ?? (isDraftPreview ? (zh ? "发送前预览" : "Send preview") : zh ? "历史投递原件" : "Frozen delivery record");
  }
  const closeBtn = document.querySelector<HTMLButtonElement>("#queryDialog .dialog-close");
  if (closeBtn) closeBtn.setAttribute("aria-label", zh ? "关闭预览" : "Close preview");
  $("queryTitle").textContent = title;
  const descLabel = document.getElementById("queryDescLabel");
  if (descLabel) {
    descLabel.textContent = isDraftPreview ? (zh ? "谁能读与范围" : "Who can read & scope") : zh ? "投递摘要" : "Delivery summary";
  }
  const note = $("queryDescription");
  note.textContent = description;
  if (snapshot?.inlineOnly) note.append(document.createElement("br"), turnLimits());
  const descRow = document.getElementById("queryDescRow");
  if (descRow) descRow.hidden = !description && !snapshot?.inlineOnly;

  const notifyRow = document.getElementById("queryNotifyRow");
  const notifyLabel = document.getElementById("queryNotifyLabel");
  const notifyVal = document.getElementById("queryNotifyValue");
  if (notifyRow && notifyLabel && notifyVal) {
    notifyLabel.textContent = zh ? "谁会被唤醒" : "Who will be notified";
    notifyVal.textContent = opts.notifiedText ?? "";
    notifyRow.hidden = !opts.notifiedText;
  }

  const matRow = document.getElementById("queryMaterialsRow");
  const matLabel = document.getElementById("queryMaterialsLabel");
  const matVal = document.getElementById("queryMaterialsValue");
  if (matRow && matLabel && matVal) {
    matLabel.textContent = zh ? "附带材料" : "Included materials";
    matVal.textContent = opts.materialsText ?? "";
    matRow.hidden = !opts.materialsText;
  }

  const summaryBox = document.getElementById("querySummary");
  if (summaryBox) {
    summaryBox.hidden = Boolean(descRow?.hidden && notifyRow?.hidden && matRow?.hidden);
  }

  $("queryMeta").innerHTML = snapshot ? [
    ...snapshot.layers.map((l) => `<span class="layer">${layerName(l)}</span>`),
    `<span title="${tr("Content hash")} · ${escapeHtml(snapshot.hash)}">${formatBytes(snapshot.byteSize)}</span>`,
    ...(snapshot.dropped ?? []).map((l) => `<span class="warn">${zh ? "因长度限制已省略" : "Dropped for length:"} ${layerName(l)}</span>`),
    snapshot.overflow ? `<span class="warn">${tr("The message alone exceeds the context limit, so it was not sent")}</span>` : "",
  ].join("") : "";
  const message = $("queryDraft");
  message.hidden = !draft;
  message.querySelector("strong")!.textContent = zh ? "你的消息" : "Your message";
  message.querySelector("pre")!.textContent = draft ?? "";
  const rawDetails = document.getElementById("queryRawDetails") as HTMLDetailsElement | null;
  const rawSummary = document.getElementById("queryRawSummary");
  if (rawSummary) {
    const baseLabel = zh ? "原始投递详情与执行规则" : "Raw delivery details & execution policy";
    rawSummary.textContent = snapshot ? `${baseLabel} · ${formatBytes(snapshot.byteSize)}` : baseLabel;
  }
  if (rawDetails) {
    rawDetails.hidden = !snapshot && !draft;
    rawDetails.open = Boolean(opts.expandRaw);
  }
  $("queryLabel").textContent = snapshot ? (zh ? "完整上下文" : "Full context") : "";
  const copy = $("copyQuery");
  resetCopy(copy);
  copy.textContent = zh ? "复制全文" : "Copy full text";
  copy.onclick = () => void copyText(copy, $("queryPreview").textContent ?? "");
  copy.hidden = !snapshot;
  $("queryPreview").replaceChildren();
  if (snapshot) appendOriginal($("queryPreview"), snapshot.query);
  const footer = document.getElementById("queryFooter");
  if (footer) {
    footer.textContent = opts.footerText ?? "";
    footer.hidden = !opts.footerText;
  }
  openQueryPreviewPane();
}

/** The viewer and its renderers load on first use, so the main bundle stays small. */
export async function showArtifact(id: string) {
  (await import("./viewer/index.js")).openViewer(id).catch((error) => toast(localizeErrorMessage(error), "error"));
}

export const BUDGET_INPUTS = ([
  { id: "roundBudget", key: "maxAutoRounds", label: "Auto rounds", field: "roundBudget" },
  { id: "messageBudget", key: "agentMessagesPerMinute", label: "AI messages / min", field: "messageBudget" },
  { id: "seatBudget", key: "maxConcurrent", label: "Working at once", field: "maxConcurrent" },
  { id: "wakeupBudget", key: "maxWakeupsPerTrace", label: "Wake-ups per thread", field: "maxWakeups" },
] as const).map(input => ({ ...input, ...BUDGETS[input.key] }));

const FRONTMATTER_LABELS: Record<string, string> = {
  wakeMode: "wake.mode",
  coordinator: "wake.coordinator",
  ...Object.fromEntries(TUNABLE_BUDGETS.map(key => [key, BUDGETS[key].path])),
};

// Opening Work from the workspace does not change the selected room.
// Pin the editor to its own target through tab switches and publication.
const ruleRoom = () => model().rooms.find(r => r.id === ui.ruleRoomId);
export function showRules(scope: "room" | "global", roomId = room().id) {
  const current = scope === "global" ? room(roomId) : model().rooms.find(r => r.id === roomId);
  if (!current) return toast(tr("This room is unavailable. Reopen the work to check access."), "error");
  ui.ruleScope = scope;
  ui.ruleRoomId = roomId;
  ui.ruleRevision = scope === "global" ? model().globalRevision : current.policyRevision;
  ($("rulesEditor") as HTMLTextAreaElement).value = scope === "global" ? model().globalDocument : current.document;
  for (const input of BUDGET_INPUTS) {
    const el = $(input.id) as HTMLInputElement;
    delete el.dataset.draft;
    el.min = String(input.min);
    el.max = String(input.max);
    el.value = String(current[input.field]);
    el.disabled = scope === "global";
  }
  const budgets = document.querySelector(".rule-options") as HTMLElement | null;
  if (budgets) budgets.hidden = scope === "global";
  $("rulesDialog").querySelector("h2")!.textContent = scope === "global" ? tr("Global rules") : tr("Room rules");
  $("rulesDialog").querySelector(".room-eyebrow")!.textContent =
    scope === "global" ? `v${ui.ruleRevision}` : tr("Every publish keeps a version");
  $("rulesDescription").textContent =
    scope === "global"
      ? tr("Sent with every delivery, in every room")
      : language() === "zh-CN" ? `“${current.name}”的房间约定 v${current.revision}。正文说明协作方式，顶部可选的 YAML 策略头将被校验并执行。` : `Rules for “${current.name}”, v${current.revision}. The text tells members how to work together; an optional YAML policy header at the top is validated and enforced.`;
  $("rulesValidation").textContent =
    scope === "global" ? tr("The text applies from the next delivery") : tr("Limits apply right away; the text applies from the next delivery");
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-scope]"))
    button.classList.toggle("selected", button.dataset.scope === scope);
  validateRules(false);
  const dialog = $("rulesDialog") as HTMLDialogElement;
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
}

/**
 * Validate the draft with the same parser the server uses, so a bad policy header is caught while
 * typing — and show exactly what will take effect.
 */
export function validateRules(interacted = true): boolean {
  const text = ($("rulesEditor") as HTMLTextAreaElement).value;
  const out = $("rulesPolicy");
  const publish = $("publishRules") as HTMLButtonElement;
  const problems: string[] = [];
  if (ui.ruleScope === "room" && !ruleRoom()) problems.push(tr("This room is unavailable. Reopen the work to check access."));
  if (!text.trim()) problems.push(tr("The text can't be empty"));
  let parsed: ParsedPolicyDocument | undefined;
  try {
    parsed = parsePolicyDocument(text.trim());
  } catch (error) {
    if (error instanceof PolicyFrontmatterError) problems.push(...error.problems);
    else problems.push(String(error));
  }
  $("insertFrontmatter").hidden = ui.ruleScope !== "room" || /^---[ \t]*\r?\n/.test(text.trimStart());
  for (const input of BUDGET_INPUTS) {
    const el = $(input.id) as HTMLInputElement;
    const fixed = ui.ruleScope === "room" ? parsed?.policy[input.key] : undefined;
    if (fixed !== undefined) {
      el.dataset.draft ??= el.value;
      el.value = String(fixed);
    } else if (el.dataset.draft !== undefined) {
      el.value = el.dataset.draft;
      delete el.dataset.draft;
    }
    el.readOnly = fixed !== undefined;
    el.title = fixed === undefined ? "" : language() === "zh-CN" ? `在策略头中编辑 ${input.path}` : `Edit ${input.path} in the policy header`;
    const n = Number(el.value);
    const bad = !el.disabled && !inBudgetRange(n, input);
    el.classList.toggle("invalid", bad);
    if (bad) problems.push(language() === "zh-CN" ? `${tr(input.label)}必须是 ${input.min} 到 ${input.max} 之间的整数` : `${input.label} must be a whole number from ${input.min} to ${input.max}`);
  }
  if (parsed?.policy.coordinator && ui.ruleScope === "room") {
    const ref = parsed.policy.coordinator.replace(/^@/, "");
    const ok = ruleRoom()?.members.some((id) => {
      const s = session(id)!;
      return s.alias === ref || s.id === ref || s.participantId === ref;
    });
    if (!ok) problems.push(language() === "zh-CN" ? `wake.coordinator “${parsed.policy.coordinator}”不是这个房间的成员` : `wake.coordinator "${parsed.policy.coordinator}" is not a member of this room`);
  }
  publish.disabled = problems.length > 0;
  if (!interacted && !text.trim()) {
    setHtml(out, "");
    out.className = "rules-policy";
    return false;
  }
  if (problems.length) {
    out.className = "rules-policy invalid";
    setHtml(out, `<b>${tr("Can't publish")}</b>${problems.map((p) => `<span>${escapeHtml(p)}</span>`).join("")}`);
    return false;
  }
  const effective = Object.entries(parsed?.policy ?? {}).filter(([key]) => key !== "version");
  out.className = `rules-policy ${effective.length ? "active" : ""}`;
  if (ui.ruleScope === "global") {
    setHtml(
      out,
      parsed?.hasFrontmatter
        ? `<b>${tr("Note")}</b><span>${tr("Policy headers in global rules are not enforced; only the text is sent to members.")}</span>`
        : `<b>${tr("Text")}</b><span>${tr("Applies from the next delivery.")}</span>`,
    );
    return true;
  }
  setHtml(out, effective.length
    ? `<b>${tr("Enforced once published")}</b>${effective
        .map(([key, value]) => `<span class="policy-chip"><em>${FRONTMATTER_LABELS[key] ?? key}</em>${escapeHtml(key === "wakeMode" ? modeLabel(String(value)) : value)}</span>`)
        .join("")}<small>${tr("Edit the shaded limits in the policy header.")}</small>`
    : `<b>${tr("Text only")}</b><span>${tr("Limits come from the fields below. “Insert policy header” writes them into the document so they are versioned with it.")}</span>`);
  return true;
}

export function insertFrontmatter() {
  const editor = $("rulesEditor") as HTMLTextAreaElement;
  if (/^\s*---\s*\n/.test(editor.value)) return toast(tr("The document already has a policy header"));
  const current = ruleRoom();
  if (!current) return toast(tr("This room is unavailable. Reopen the work to check access."), "error");
  const lead = current.coordinator ? session(current.coordinator) : undefined;
  const fields = (section: string) => BUDGET_INPUTS
    .filter(input => input.path.startsWith(section + "."))
    .map(input => `  ${input.path.split(".")[1]}: ${$<HTMLInputElement>(input.id).value}`);
  const header = [
    "---",
    "version: 1",
    "wake:",
    `  mode: ${current.mode}`,
    lead && current.mode === "coordinator" ? `  coordinator: ${lead.alias}` : "",
    ...fields("wake"),
    "budget:",
    ...fields("budget"),
    "---",
    "",
  ]
    .filter((line) => line !== "")
    .join("\n");
  editor.value = `${header}\n\n${editor.value.trimStart()}`;
  editor.focus();
  editor.setSelectionRange(0, header.length);
  editor.scrollTop = 0;
  validateRules();
}

export async function publishRules() {
  if (!validateRules()) return;
  const text = ($("rulesEditor") as HTMLTextAreaElement).value.trim();
  const budgets = Object.fromEntries(BUDGET_INPUTS.flatMap(({ key, id }) => {
    const input = $<HTMLInputElement>(id);
    return input.readOnly || input.disabled ? [] : [[key, Number(input.value)]];
  }));
  await act(async () => {
    const expectedRevision = ui.ruleRevision;
    try {
      if (ui.ruleScope === "global") await api.publishGlobalPolicy(text, expectedRevision);
      else await api.publishRoomPolicy(ui.ruleRoomId, { markdown: text, expectedRevision, ...budgets });
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "stale_policy_revision") throw error;
      const out = $("rulesPolicy");
      out.className = "rules-policy invalid";
      out.textContent = language() === "zh-CN"
        ? "规则或限额已在别处更新。草稿已保留，请复制后重新打开，对照最新版本再发布。"
        : "Rules or limits changed elsewhere. Your draft is here. Copy it and reopen the latest version before publishing.";
      out.setAttribute("role", "alert");
      out.scrollIntoView({ block: "nearest" });
      throw Error(out.textContent);
    }
    ($("rulesDialog") as HTMLDialogElement).close();
  }, ui.ruleScope === "global" ? tr("The text applies from the next delivery") : tr("Published: limits apply now, the text from the next delivery"));
}

export function showNameDialog(title: string, label: string, initialValue: string, description: string, callback: (value: string) => Promise<unknown> | void, maxLength: number | null = 50, kind: "name" | "message" | "create" = "name") {
  ui.nameAction = callback;
  $("nameDialogTitle").textContent = title;
  $("nameLabel").textContent = label;
  const name = $<HTMLInputElement>("nameInput");
  const message = $<HTMLTextAreaElement>("editBody");
  const field = kind === "message" ? message : name;
  for (const candidate of [name, message]) {
    candidate.hidden = candidate.disabled = candidate !== field;
    candidate.required = candidate === field;
    candidate.value = candidate === field ? initialValue : "";
    candidate.setCustomValidity("");
  }
  if (maxLength === null) field.removeAttribute("maxlength");
  else field.maxLength = maxLength;
  $<HTMLLabelElement>("nameLabel").htmlFor = field.id;
  $("nameForm").querySelector("button[type=submit]")!.textContent = kind === "create"
    ? language() === "zh-CN" ? "创建房间" : "Create room"
    : language() === "zh-CN" ? "保存" : "Save";
  $("nameDescription").textContent = description;
  ($("nameDialog") as HTMLDialogElement).showModal();
  field.focus();
}
