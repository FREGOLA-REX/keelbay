import { assignmentInputs } from "./assignment-inputs.js";
import { api } from "./api.js";
import type { Overview } from "./context-model.js";
import { escapeHtml as h } from "./format.js";
import type { Learning } from "./learning-model.js";
import { language, tr } from "./locale.js";
import { session, ui } from "./state.js";
import { memberName } from "./work-controls.js";

type Preview = {
  preview: string;
  resources: { topic: string; version: string; required: boolean }[];
  deferred: { version: string }[];
  requiresConfirmation?: boolean;
  completionPolicy?: "delivery" | "owner_acceptance" | "legacy";
};

type CreateWorkDraft = {
  title: string;
  objective: string;
  project: string;
  local: boolean;
  requireOwnerAcceptance: boolean;
};

const CREATE_WORK_DRAFT_STORAGE_KEY = "keelbay.createWorkDrafts.v1";

/** Preserves in-progress New Work drafts across adding room members, toggling language, or daemon
 * restart within the same workspace (`ux-check`, `QA-R2-REAL-006`). Wiped immediately on successful
 * submit or explicit owner revocation (`clearCreateWorkDrafts({ purgeStorage: true })`). */
const createDraftsByRoom = new Map<string, CreateWorkDraft>();

function readStoredCreateDrafts(): Record<string, CreateWorkDraft> {
  try {
    const raw = sessionStorage.getItem(CREATE_WORK_DRAFT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeStoredCreateDraft(roomId: string, draft: CreateWorkDraft | null) {
  const wsId = ui.snapshot?.workspaceId;
  if (!wsId) return;
  const key = JSON.stringify([wsId, roomId]);
  const map = readStoredCreateDrafts();
  if (!draft) {
    if (key in map) delete map[key];
  } else {
    map[key] = draft;
  }
  try {
    if (Object.keys(map).length) sessionStorage.setItem(CREATE_WORK_DRAFT_STORAGE_KEY, JSON.stringify(map));
    else sessionStorage.removeItem(CREATE_WORK_DRAFT_STORAGE_KEY);
  } catch {
    // ignore storage limits
  }
}

export function clearCreateWorkDrafts(options?: { purgeStorage?: boolean }) {
  createDraftsByRoom.clear();
  if (options?.purgeStorage) {
    try {
      sessionStorage.removeItem(CREATE_WORK_DRAFT_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}

export function eligibleAssigneeOptionsHtml(roomId: string): string {
  const members = ui.model?.rooms.find((r) => r.id === roomId)?.members ?? [];
  return members
    .filter((id) => session(id)?.writable && session(id)?.enabled)
    .map((id) => `<option value="${h(id)}">${h(memberName(id))} · @${h(session(id)?.alias)}</option>`)
    .join("");
}

function applyAssigneeAvailability(form: HTMLFormElement, optionsHtml: string, zh: boolean): boolean {
  const select = form.querySelector<HTMLSelectElement>('select[name="assignee"]');
  const notice = form.querySelector<HTMLElement>("[data-no-assignee-notice]");
  const submit = form.querySelector<HTMLButtonElement>("button[type=submit]");
  if (!select || !notice || !submit) return false;
  const previous = select.value;
  const hasAssignee = /<option\b[^>]*value="[^"]+"/i.test(optionsHtml);
  if (hasAssignee) {
    select.innerHTML = optionsHtml;
    select.disabled = false;
    if (previous && [...select.options].some((o) => o.value === previous)) {
      select.value = previous;
    }
    notice.hidden = true;
    notice.replaceChildren();
    submit.disabled = false;
    submit.removeAttribute("aria-disabled");
    submit.removeAttribute("title");
    return true;
  }
  const emptyOptionLabel = zh ? "当前房间暂无可用负责人" : "No eligible assignee in this room";
  select.innerHTML = `<option value="" disabled selected>${h(emptyOptionLabel)}</option>`;
  select.disabled = true;
  notice.hidden = false;
  const guidance = zh
    ? "请先为房间添加至少一个可接收会话后再发起工作（已填写的目标草稿会自动保留）。"
    : "Add at least one writable session to this room before starting work — your objective draft will be preserved.";
  const addLabel = zh ? "＋ 添加成员" : "＋ Add members";
  notice.innerHTML = `<strong>${h(zh ? "尚无可用负责人" : "No assignee available yet")}</strong>
    <p>${h(guidance)}</p>
    <button type="button" class="button secondary" data-work-add-members>${h(addLabel)}</button>`;
  const addBtn = notice.querySelector<HTMLButtonElement>("[data-work-add-members]");
  if (addBtn) {
    addBtn.onclick = () => {
      document.getElementById("addMember")?.click();
    };
  }
  submit.disabled = true;
  submit.setAttribute("aria-disabled", "true");
  submit.title = guidance;
  return false;
}

/** Called from `render()` so adding a member via `#membersDialog` immediately unlocks the mounted
 * `#newAssignment` form without wiping the user's objective draft (`ux-check`). */
export function syncMountedNewAssignment() {
  const form = document.getElementById("newAssignment") as HTMLFormElement | null;
  if (!form || !form.isConnected) return;
  const roomId = form.dataset.roomId;
  if (!roomId) return;
  const hadEnabled = !form.querySelector<HTMLButtonElement>("button[type=submit]")?.disabled;
  const hasNow = applyAssigneeAvailability(form, eligibleAssigneeOptionsHtml(roomId), language() === "zh-CN");
  if (!hadEnabled && hasNow) {
    form.dispatchEvent(new Event("change", { bubbles: true }));
  }
}

export async function newAssignment(body: HTMLElement, roomId: string, options: string, back: string,
  context: boolean, learning: boolean) {
  const zh = language() === "zh-CN";
  const projects = context ? (await api.tool<Overview>("context_overview", {})).projects
    .filter(p => !p.archived && p.sources.includes(roomId)) : [];
  const memories = learning ? (await api.tool<Learning>("learning_overview", {})).versions
    .filter(v => v.mode === "memory" && v.active) : [];
  const wsId = ui.snapshot?.workspaceId;
  const savedDraft =
    createDraftsByRoom.get(roomId) ??
    (wsId ? readStoredCreateDrafts()[JSON.stringify([wsId, roomId])] : undefined);
  if (savedDraft && !createDraftsByRoom.has(roomId)) {
    createDraftsByRoom.set(roomId, savedDraft);
  }
  body.innerHTML = `${back}<form id="newAssignment" class="work-new" data-room-id="${h(roomId)}">
    <label>${zh ? "工作标题（选填）" : "Work title (optional)"}
      <input type="text" name="title" maxlength="120" placeholder="${h(zh ? "简短标题，留空将按目标首句自动生成" : "Short name; auto-derived from the first sentence if left blank")}" /></label>
    <label>${zh ? "目标与限制" : "Goal and constraints"}
      <textarea name="objective" rows="3" maxlength="4096" required></textarea></label>
    <label>${zh ? "负责人" : "Assignee"}<select name="assignee" required>${options}</select></label>
    <div class="work-no-assignee-notice" role="status" data-no-assignee-notice hidden></div>
    <label>${tr("Project")}<select name="project">
      <option value="">${zh ? "不绑定项目" : "No project"}</option>
      ${projects.map(p => `<option value="${h(p.id)}">${h(p.title)} · ${tr("Revision")} ${p.revision}</option>`).join("")}
    </select></label>
    <div data-assignment-inputs></div><div data-required></div>
    <label><input type="checkbox" name="local"> ${zh ? "只在本地核对，确认不会产生外部操作" : "Local checks only, with no external actions"}</label>
    <label><input type="checkbox" name="requireOwnerAcceptance"> ${tr("Confirm before delivery (require my formal acceptance)")}</label>
    <div role="status" data-scope></div>
    <button type="submit" class="button primary"></button></form>`;
  const form = body.querySelector<HTMLFormElement>("#newAssignment")!;
  const titleEl = form.querySelector<HTMLInputElement>('input[name="title"]')!;
  const objectiveEl = form.querySelector<HTMLTextAreaElement>('textarea[name="objective"]')!;
  const projectEl = form.querySelector<HTMLSelectElement>('select[name="project"]')!;
  const localEl = form.querySelector<HTMLInputElement>('input[name="local"]')!;
  const acceptEl = form.querySelector<HTMLInputElement>('input[name="requireOwnerAcceptance"]')!;
  if (savedDraft) {
    titleEl.value = savedDraft.title;
    objectiveEl.value = savedDraft.objective;
    if (savedDraft.project && [...projectEl.options].some((o) => o.value === savedDraft.project)) {
      projectEl.value = savedDraft.project;
    }
    localEl.checked = savedDraft.local;
    acceptEl.checked = savedDraft.requireOwnerAcceptance;
  }
  const persistDraft = () => {
    const draft: CreateWorkDraft = {
      title: titleEl.value,
      objective: objectiveEl.value,
      project: projectEl.value,
      local: localEl.checked,
      requireOwnerAcceptance: acceptEl.checked,
    };
    if (draft.title || draft.objective || draft.project || draft.local || draft.requireOwnerAcceptance) {
      createDraftsByRoom.set(roomId, draft);
      writeStoredCreateDraft(roomId, draft);
    } else {
      createDraftsByRoom.delete(roomId);
      writeStoredCreateDraft(roomId, null);
    }
  };
  const submit = form.querySelector<HTMLButtonElement>("button[type=submit]")!;
  const inputs = assignmentInputs(form, roomId);
  const status = form.querySelector<HTMLElement>("[data-scope]")!;
  let approved: { preview: string; idempotencyKey: string } | undefined;
  const renderScope = (result: Preview, local: boolean) => {
    approved = { preview: result.preview, idempotencyKey: crypto.randomUUID() };
    status.innerHTML = `<strong>${zh ? "本次提供" : "Included"} · ${result.resources.length}</strong>
      ${result.resources.map(v => `<p title="${h(v.version)}">${h(v.topic)}
        ${v.required ? (zh ? "（必读）" : "(required)") : ""}</p>`).join("")}
      ${result.deferred.length ? `<p>${zh ? "超出预算，按需打开" : "Available on request due to budget"} · ${result.deferred.length}</p>` : ""}
      <small>${zh ? "仅展示当前有权提供的版本。预览不计入已读。" : "Only permitted versions are shown. Preview does not count as reading."}</small>`;
    submit.textContent = local ? (zh ? "确认派发" : "Dispatch") : (zh ? "建单并等待批准" : "Create for approval");
  };
  const invalidate = () => {
    approved = undefined;
    status.replaceChildren();
    const local = localEl.checked;
    submit.textContent = local ? tr("Start work") : (zh ? "建单并等待批准" : "Create for approval");
    applyAssigneeAvailability(form, eligibleAssigneeOptionsHtml(roomId) || options, zh);
  };
  function update() {
    const data = new FormData(form);
    const applicable = memories.filter(v => v.readers.some(r => r.id === data.get("assignee")) &&
      (v.scope.kind === "workspace" || (v.scope.kind === "room" && v.scope.id === roomId) ||
        (v.scope.kind === "project" && v.scope.id === data.get("project"))));
    form.querySelector("[data-required]")!.innerHTML = applicable.length ?
      `<fieldset><legend>${zh ? "必读原件" : "Required originals"}</legend>
      ${applicable.map(v => `<label title="${h(v.id)}"><input type="checkbox" name="required" value="${h(v.id)}">
        ${h(v.topic ?? v.id)}</label>`).join("")}</fieldset>` : "";
  }
  invalidate();
  update();
  form.oninput = event => {
    persistDraft();
    invalidate();
    if (event.target instanceof HTMLSelectElement) update();
  };
  form.onchange = () => {
    persistDraft();
    update();
  };
  return async (current: HTMLFormElement, data: FormData) => {
    if (current !== form) return;
    const assignee = String(data.get("assignee") ?? "").trim();
    if (!assignee) {
      applyAssigneeAvailability(form, eligibleAssigneeOptionsHtml(roomId), zh);
      throw Error(
        zh
          ? "请先为房间添加至少一个可接收会话后再发起工作。"
          : "Add at least one writable session to this room before starting work.",
      );
    }
    const project = projects.find(p => p.id === data.get("project"));
    const required = data.getAll("required");
    const local = data.has("local");
    const completionPolicy = data.has("requireOwnerAcceptance")
      ? "owner_acceptance"
      : local
        ? "delivery"
        : "owner_acceptance";
    const title = String(data.get("title") ?? "").trim();
    const input = {
      roomId,
      ...(title ? { title } : {}),
      objective: String(data.get("objective") ?? "").trim(),
      inputs: inputs(),
      assignee,
      project: project ? { id: project.id, revision: project.revision } : null,
      requiredItems: ["result"],
      effect: local ? "local" : "unknown",
      completionPolicy,
      ...(required.length ? { requiredResources: required } : {}),
    };
    if (approved) {
      const created = await api.tool<{ workId: string }>("work_start", { ...input, ...approved });
      createDraftsByRoom.delete(roomId);
      writeStoredCreateDraft(roomId, null);
      return created;
    }
    const result = await api.tool<Preview>("work_preview", input);
    const canOneClick =
      result.resources.length === 0 &&
      result.deferred.length === 0 &&
      !result.requiresConfirmation;
    if (canOneClick) {
      try {
        const created = await api.tool<{ workId: string }>("work_start", {
          ...input,
          preview: result.preview,
          idempotencyKey: crypto.randomUUID(),
        });
        createDraftsByRoom.delete(roomId);
        writeStoredCreateDraft(roomId, null);
        return created;
      } catch (e) {
        if (e instanceof Error && e.message === "preview_changed") {
          const fresh = await api.tool<Preview>("work_preview", input);
          renderScope(fresh, local);
          throw Error(tr("Preview changed. Review the updated scope before dispatching."));
        }
        throw e;
      }
    }
    renderScope(result, local);
  };
}
