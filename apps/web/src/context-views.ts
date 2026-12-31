import { markedMessageIds } from "@keelbay/core";
import { appendOriginal } from "./original-text.js";
import { bi, language, labels, tr } from "./locale.js";
import { sourceWarning } from "./native-status.js";
import { providerLabel } from "./model.js";
import { decisionLabel, warning } from "./acceptance.js";
import { escapeHtml as h, plural } from "./format.js";
import type { Entry, Overview, Preview, Project, Selection, Source } from "./context-model.js";

const statuses = labels<string>({
  offered: "Offered", active: "Active", finished: "Finished", expired: "Expired",
  invalidated: "Invalidated", revoked: "Revoked", paused: "Paused", unavailable: "Unavailable",
  partial: "Partial", complete: "Complete", indexing: "Indexing", recent_only: "Recent records only",
});
export const statusLabel = (state: string) =>
  language() === "zh-CN" ? statuses[state] ?? state.replaceAll("_", " ") : state.replaceAll("_", " ");

const messages = labels<string>({
  "pairing_unavailable": "Check the pairing code and selected session. Request a new code if needed.",
  "empty_selection": "No records in this range. Check the source and time range.",
  "expired": "The expiry time has passed. Choose a future time.",
  "narrow_the_selection": "Choose a smaller range of up to 10,000 records.",
  "stale_revision": "This project changed. Reopen Projects and review the latest sources before editing.",
  "unavailable": "Access or availability changed. Check the current sources and reader.",
  "invalid_time_range": "Select a valid time range.",
  "preview_changed": "The records, permissions or acceptance changed. Review the updated selection before sharing.",
  "recipient_restricted": "This reader lacks access to a source behind the selection. Choose an authorized reader or remove the restricted records.",
  "incomplete_learning_source": "This record is incomplete. Index the original conversation and select the full entry to allow learning.",
  "historical_learning_source": "This answer no longer has a valid acceptance. Share it as read-only history or choose a current source.",
  "unavailable or superseded reference": "A selected version is no longer available. Clear the selection and check the current originals.",
});
const extraErrors: Record<string, [string, string]> = {
  memory_revival_blocked: [
    "This memory was previously withdrawn and cannot be silently restored. Submit revised wording if you want to record a new version.",
    "该条记录此前已被撤回，系统已自动阻止重复恢复；如需重新记录请以新表述提交。",
  ],
  unqualified_candidate: [
    "This candidate has not passed the required verification checks yet and cannot be adopted.",
    "该候选版本尚未通过所需的验证门槛，暂时无法采用。",
  ],
  support_unavailable: [
    "One or more supporting originals are no longer available. Refresh to inspect current permissions.",
    "一项或多项依据原件已不可用，请刷新核对当前权限。",
  ],
  conflicting_asset: [
    "Another active version already covers this topic and scope. Revise or withdraw it first.",
    "同作用域下已有生效版本覆盖该主题，请先修订或撤回原版本。",
  ],
  usercard_private_only: [
    "User cards must remain private to a single session and cannot be shared to a room or workspace.",
    "用户卡仅限单一会话私有，不能共享至房间或工作区。",
  ],
  project_local_identifier_detected: [
    "Remove project names, room IDs, or local paths before promoting this memory to workspace scope.",
    "检测到项目名、房间标识或本机路径，请改写为通用表述后再提级至工作区。",
  ],
  promotion_unavailable: [
    "Only active project memories with complete originals can be promoted to workspace scope.",
    "仅支持将依据完整且生效中的项目记忆提级至工作区。",
  ],
  narrower_scope_required: [
    "Choose a narrower scope or confirm workspace-level generalization before saving.",
    "请选择更窄的作用域，或先确认跨工作区通用表述后再保存。",
  ],
  method_unavailable: [
    "This method is no longer available. Refresh to check the latest versions.",
    "该方法已不可用，请刷新查看最新版本。",
  ],
  format_evaluation_unavailable: [
    "This method has no format verifier. Verify it via Replay in Learning before reusing on another host.",
    "该方法未配置格式校验器，请前往「学习」通过回放验证后再跨宿主复用。",
  ],
  capability_disabled: [
    "This learning capability is currently disabled in settings.",
    "当前设置尚未启用该学习能力，请先在设置中开启。",
  ],
  memory_size: [
    "This memory exceeds the allowed length limit. Shorten the content and try again.",
    "记忆正文超过长度限制，请精简后再试。",
  ],
  too_many_sources: [
    "Too many source originals selected. Choose fewer sources and try again.",
    "选择的原件数量过多，请减少后再试。",
  ],
  already_taken_back: [
    "This change has already been taken back.",
    "该项变更已经收回，无需重复操作。",
  ],
  learning_source_unavailable: [
    "The selected learning original is no longer available or was revoked. Refresh to check current permissions.",
    "所选学习原件已不可用或已撤权，请刷新核对最新权限。",
  ],
  blind_original_required: [
    "Blind first drafts require an authorized room original sent by you for a current room member.",
    "盲审首稿需要你本人在房间中发出、且已授予当前成员学习权限的原件。",
  ],
  blind_isolation_unproven: [
    "The sealed blind draft no longer matches this room, reviewer, or objective. Seal a fresh draft first.",
    "盲审首稿与当前房间、复核人或任务目标不再一致，请重新封存一份首稿。",
  ],
  project_binding_changed: [
    "The project binding changed since this original was authorized. Refresh and select a current original.",
    "项目绑定已发生变化，请刷新并重新选择有效原件。",
  ],
  excluded_source_conflict: [
    "A source cannot be both allowed and excluded in the project trust policy.",
    "同一来源不能同时出现在允许列表与排除列表中。",
  ],
  source_not_in_project: [
    "Every allowed source must be linked to this project first.",
    "所有允许的来源必须先关联到该项目。",
  ],
  target_session_unavailable: [
    "One or more target sessions are archived, disabled, or read-only.",
    "所选目标会话中存在已归档、停用或只读会话。",
  ],
  trust_policy_not_found: [
    "No project trust policy is configured for this project.",
    "该项目尚未配置信任策略。",
  ],
  external_reader_present: [
    "Remove external read-only readers from this room before switching to Personal team mode.",
    "切换为个人协同空间前，请先移除该房间中的外部只读读者。",
  ],
  cross_room_share_present: [
    "Revoke active cross-room shares from this room before switching to Personal team mode.",
    "切换为个人协同空间前，请先撤销该房间指向房外的活跃跨房共享。",
  ],
  model_not_authorized: [
    "Background model calls are not authorized yet. Authorize recommended models in Learning first.",
    "后台模型调用尚未授权，请先在「学习」中授权启用模型。",
  ],
  model_unconfigured: [
    "No background model route is configured for this step. Review model settings in Learning.",
    "此步骤尚未配置后台模型路由，请在「学习」高级设置中检查模型绑定。",
  ],
  budget_exhausted: [
    "Daily background step or model call budget has been reached.",
    "今日后台步骤或模型调用额度已用完。",
  ],
  source_changed: [
    "The underlying original changed. Refresh to inspect the current record.",
    "所依赖的原件已变化，请刷新查看最新记录。",
  ],
  independent_review_required: [
    "This proposed method needs an independent review before it can be tried or replayed.",
    "该方法需要先通过独立初审，才能进行试用或回放验证。",
  ],
  trial_scope_changed: [
    "The selected trial original does not match this method’s scope or reader.",
    "所选试用原件与该方法的作用域或读者不匹配。",
  ],
  platform_issue_unavailable: [
    "This platform issue is already resolved or no longer exists.",
    "该平台问题已解决或不存在。",
  ],
  replay_unavailable: [
    "No active replay session was found for this version. Refresh to check its status.",
    "未找到该版本的活跃回放记录，请刷新查看最新状态。",
  ],
  invalid_draft: [
    "The draft output was empty or exceeded the maximum size limit.",
    "首稿输出为空或超过最大长度限制。",
  ],
  already_bound: [
    "This session already has an agent connected. Refresh to inspect it.",
    "此会话已关联智能体，请刷新查看当前连接。",
  ],
  agent_name_in_use: [
    "Choose a different name for the new agent.",
    "该智能体名称已被占用，请换一个名称。",
  ],
  unchanged_selection: [
    "The selection is unchanged.",
    "所选内容未发生变化。",
  ],
  version_unavailable: [
    "A selected version is no longer available.",
    "所选版本已不可用。",
  ],
  refresh_required: [
    "Requirements changed. Refresh to see which steps remain.",
    "条件已变化，请刷新查看剩余步骤。",
  ],
  session_changed: [
    "The app connection changed. Refresh to check it again.",
    "应用连接已变化，请刷新后重试。",
  ],
};
export const contextError = (code: string) => {
  if (Object.hasOwn(messages, code)) return messages[code];
  const pair = extraErrors[code];
  return pair ? bi(pair[0], pair[1]) : undefined;
};

export const button = (op: string, label: string, value = "", primary = false) =>
  `<button class="button ${primary ? "primary" : "secondary"}" type="button" data-context="${op}" value="${h(value)}">${h(label)}</button>`;
const option = (id: string, title: string, selected = "") =>
  `<option value="${h(id)}" ${selected === id ? "selected" : ""}>${h(title)}</option>`;
export const when = (s: string) => (Number.isFinite(Date.parse(s)) ? new Date(s).toLocaleString(language()) : tr("Unknown time"));
// HTML parsing drops NULs and normalizes CRLF. Keep record text out of
// markup in search, the selection list and every preview page.
function excerpt(e: Entry, origin: string) {
  const copy = document.createElement("div");
  copy.className = "context-copy";
  const role = e.role === "input" ? tr("Input") : e.phase === "commentary" ? tr("Progress") : tr("Reply");
  copy.innerHTML = `<small><b>${h(origin)}</b> · ${h(role)} · ${h(when(e.time))}${e.revision ? " · v" + e.revision : ""}</small>${sourceWarning(e.sourceClipped)}${warning(e.relatedAcceptance)}<span></span>`;
  appendOriginal(copy.querySelector(":scope > span")!, e.text);
  if (e.truncated) copy.append(tr("… (excerpt)"));
  return copy;
}

/** All names are derived from the latest authorized overview. Select values
 * always retain the original IDs, even when display names collide. */
export function contextViews(current: () => Overview) {
  // The catalog is replaced as a whole. Resolve each display name once per
  // overview, including rooms and direct chats that share a title.
  let previous: Overview | undefined;
  const names = new Map<string, string>();
  const origin = (id: string) => {
    const catalog = current();
    if (catalog !== previous) {
      names.clear();
      const seen = new Set<string>();
      const duplicates = new Set<string>();
      const add = (id: string, title: string) => {
        if (seen.has(title)) duplicates.add(title);
        seen.add(title);
        names.set(id, title);
      };
      for (const s of catalog.sources) add(s.id, s.title + " · " + providerLabel(s.provider));
      for (const c of catalog.conversations) add(c.id, (c.kind === "room" ? tr("Room") : tr("Direct")) + " · " + c.title);
      for (const [key, title] of names) if (duplicates.has(title)) names.set(key, title + " · " + key);
      previous = catalog;
    }
    return names.get(id) ?? id;
  };
  const sources = () => [
    ...current().sources.filter((s) => s.enabled && s.provider !== "reader"),
    ...current().conversations,
  ].map(({ id }) => ({ id, title: origin(id) }));
  function indexStatus(session: Source) {
    const index = session.index;
    const controls = !index
      ? button("index", tr("Index history"), "start")
      : index.state === "indexing"
        ? button("index", tr("Pause"), "pause")
        : (index.state === "paused" ? button("index", tr("Resume"), "resume") : button("index", tr("Refresh"), "refresh")) +
          button("follow", index.follow ? tr("Stop following") : tr("Follow updates"));
    return `<div><strong>${h(index ? statusLabel(index.state) : tr("Recent records only"))}</strong>
      <small>${h(session.workdir ?? tr("No directory"))}</small>
      <small>${index ? h(language() === "zh-CN" ? `${index.count} 条记录 · ${index.gaps} 处缺口 · ${when(index.updatedAt)}` : `${index.count} entries · ${index.gaps} gaps · ${when(index.updatedAt)}`) : tr("Older decisions may be missing.")}</small>
      ${index?.first && index.last ? `<small>${h(when(index.first))} – ${h(when(index.last))}</small>` : ""}
      <details class="tech-details"><summary>${tr("Technical details")}</summary><dl><div><dt>${tr("Native session ID")}</dt><dd>${h(session.nativeIdentity)}</dd></div></dl></details></div>
      ${session.canIndex ? "<div>" + controls + (index ? button("index", tr("Remove index"), "remove") : "") + "</div>" : ""}`;
  }
  function historyForm(available: ReturnType<typeof sources>, project: string, source: string, query: string, substring: boolean) {
    const session = current().sources.find((s) => s.id === source);
    return `<form id="contextForm"><div class="work-row">
      <label>${tr("Project")}<select name="project">${option("", tr("All projects"))}${current().projects
        .filter((p) => !p.archived)
        .map((p) => option(p.id, p.title, project))
        .join("")}</select></label>
      <label>${tr("Source")}<select name="source">${available.length > 1 ? option("", project ? tr("All linked sources") : tr("All sources"), source) : ""}${available.map((s) => option(s.id, s.title, source)).join("")}</select></label></div>
      ${
        !available.length
          ? `<div class="work-empty">${tr("Add a session or choose a project with sources.")}</div>`
          : `
      ${session ? '<section class="context-index"></section>' : ""}
      <div class="work-row" data-query-controls><label>${tr("Search history")}<input name="query" type="search" maxlength="512" value="${h(query)}" placeholder="${tr("Search words, paths or identifiers")}"/></label>
      <button type="submit" class="button primary">${tr("Search")}</button></div>
      <label data-query-controls><input type="checkbox" name="substring" ${substring ? "checked" : ""}> ${tr("Also match part of a name or ID")}</label>
      <small data-query-controls class="search-progress" role="status">${tr("Searching history…")}</small>
      <small>${tr("Search never wakes a session. Select records across sources or choose one source to share a time range.")}</small>
      <div id="contextCoverage"></div>
      <details id="chosenRecords" hidden><summary>${tr("Review selection")}</summary><div></div></details>
      <div id="contextResults"></div><div class="work-row" id="contextMore"></div>
      <div class="work-row context-footer"><strong id="selectionCount">${language() === "zh-CN" ? "已选 0 条" : "0 selected"}</strong><div id="selectionActions">${button("clear", tr("Clear"))}${button("share", tr("Prepare handoff"), "", true)}</div></div>`
      }
    </form>`;
  }
  const sessionOptions = () =>
    current().sources.filter((s) => s.enabled).map((s) => option(s.id, origin(s.id))).join("");
  const scopeName = (ids: string[]) => (ids.length === 1 ? origin(ids[0]!) : plural(ids.length,"source"));
  const entryCopy = (e: Entry) => excerpt(e, origin(e.source));
  function resultRow(e: Entry, selected: boolean, query: string) {
    const row = document.createElement("article");
    row.className = "context-entry";
    const label = language() === "zh-CN" ? "选择以下来源的历史记录" : "Select historical entry from";
    row.innerHTML = `<input type="checkbox" aria-label="${label} ${h(origin(e.source))}" data-ref="${h(e.ref)}" ${selected ? "checked" : ""}/>${button("read", tr("Open"), e.ref)}`;
    const copy = entryCopy(e);
    const span = copy.querySelector<HTMLElement>(":scope > span")!;
    // Formatting belongs to the search result only. The selection, grant
    // preview and original retain the exact, unmodified record.
    let text = e.text;
    const needle = query.toLowerCase();
    // Only abbreviate complete Keelbay envelopes on native input hits. Keep
    // exact matches, the full excerpt and every independently authorized row.
    if (e.role === "input" && current().sources.some(s => s.id === e.source) && markedMessageIds(text).length === 1) {
      const compact = text.replace(/(^|\n)(From: [^\n]+\n\n)\[Original message · v\d+ · msg_(?:module_|web_)[^\]\s]+\]\n(?:Work [a-f0-9-]{36} · )?/u, "$1$2");
      if (compact !== text && (!needle || compact.toLowerCase().includes(needle))) {
        const more = document.createElement("details");
        const summary = document.createElement("summary");
        summary.textContent = language() === "zh-CN" ? "查看原始片段" : "Show original excerpt";
        more.append(summary);
        const full = document.createElement("span");
        appendOriginal(full, text);
        more.append(full);
        copy.append(more);
        text = compact;
      }
    }
    const first = text.toLowerCase().indexOf(needle);
    if (e.clippedEnd) {
      const cut = text.search(/\s+\S*$/u);
      if (cut > 0 && cut >= first + needle.length) text = text.slice(0, cut);
    }
    if (e.clippedStart) {
      const prefix = text.match(/^\S*\s+/u)?.[0] ?? "";
      if (prefix.length <= first) text = text.slice(prefix.length);
    }
    const plain = text.replace(/^#{1,6}\s+/gmu, "").replace(/(\*\*|`)([^\n]+?)\1/gu, "$2");
    if (!needle || plain.toLowerCase().includes(needle)) text = plain;
    span.replaceChildren();
    if (e.clippedStart) span.append("… ");
    if (needle) {
      const re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
      let start = 0;
      for (const match of text.matchAll(re)) {
        appendOriginal(span, text.slice(start, match.index));
        const mark = document.createElement("mark");
        appendOriginal(mark, match[0]);
        span.append(mark);
        start = match.index + match[0].length;
      }
      text = text.slice(start);
    }
    appendOriginal(span, text);
    if (e.clippedEnd) span.append(" …");
    row.firstElementChild!.after(copy);
    return row;
  }
  function chosenRow(e: Entry) {
    const row = document.createElement("div");
    row.className = "chosen-entry";
    const label = e.sourceClipped ? tr("Partial record") : decisionLabel(e.relatedAcceptance);
    row.innerHTML = `<div><strong>${h(origin(e.source))}</strong>${label ? `<strong class="historical-label">${h(label)}</strong>` : ""}<span></span></div>${button("removeRecord", tr("Remove"), e.ref)}`;
    appendOriginal(row.querySelector("span")!, e.text);
    return row;
  }
  function pair(readers: Awaited<ReturnType<typeof import("./api.js").api.readerAccess>>) {
    const zh = language() === "zh-CN";
    return `<p>${language() === "zh-CN" ? "在新应用中调用 <code>keelbay_pair</code>。请先核对该对话里的配对码，再在这里连接。" : "Call <code>keelbay_pair</code> in the new app. Check the code in that conversation before connecting it here."}</p>
    <form id="contextForm"><label>${tr("Reader identity")}<select name="recipient">${option("", tr("New read-only session"))}${sessionOptions()}</select></label>
      <label id="readerLabel">${tr("Name for the new reader")}<input name="name" maxlength="90" placeholder="${tr("Claude · refund review")}"></label>
      <label>${tr("Code from the new app")}<input name="code" required maxlength="32" autocomplete="off"></label>
      <p>${tr("Choosing an existing session grants access to its permitted history. A new reader starts with no shared records. Connections expire in one hour.")}</p>
      <button class="button primary">${tr("Confirm reader")}</button></form>
      ${readers.length ? `<section class="reader-access"><strong>${tr("End reader access")}</strong>
        ${readers.map(({ sessionId, connections, pending }) => `<div class="work-row context-separator">
          <span>${h(origin(sessionId))}<small>${[connections ? (zh ? `${connections} 个连接` : `${connections} connected`) : "",
            pending ? (zh ? `${pending} 个待连接` : `${pending} pending`) : ""].filter(Boolean).join(" · ")}</small></span>
          ${button("disconnect", tr("Disconnect readers"), sessionId)}</div>`).join("")}</section>` : ""}`;
  }
  const removeSources = (removed: string[]) => {
    const names = removed.map(origin).join("\n");
    return language() === "zh-CN"
      ? `要从项目中移除以下来源吗？涉及这些来源的项目授权将被撤销。重新关联不会恢复授权。\n\n${names}`
      : `Remove these sources from the project? Project grants using them will be revoked. Re-linking will not restore access.\n\n${names}`;
  };
  function projects(edit?: Project, trustProjectId?: string) {
    const zh = language() === "zh-CN";
    const eligibleTargets = current().sources.filter((s) => s.enabled && s.provider !== "reader");
    const activeProjects = current().projects.filter((p) => !p.archived);
    const trustSummary = (p: Project) => {
      const tp = p.trustPolicy;
      if (!tp) {
        return `<small data-trust-policy-status="none">${h(bi(
          "No trust policy (manual grants only)",
          "未配置信任策略（仅按次手动授权）",
        ))}</small>`;
      }
      const isRevoked = Boolean(tp.revokedAt);
      const isExpired = !isRevoked && Date.parse(tp.expiresAt) <= Date.now();
      const status = isRevoked ? "revoked" : isExpired ? "expired" : "active";
      const labelText = isRevoked
        ? bi("Trust policy revoked", "信任策略已撤销")
        : isExpired
          ? bi("Trust policy expired", "信任策略已过期")
          : zh
            ? `信任策略生效中 · ${tp.allowedSources.length} 个来源 → ${tp.targetSessions.length} 个会话 · 到期 ${when(tp.expiresAt)}`
            : `Trust policy active · ${tp.allowedSources.length} source(s) → ${tp.targetSessions.length} session(s) · expires ${when(tp.expiresAt)}`;
      return `<small data-trust-policy-status="${status}">${h(labelText)}</small>`;
    };
    const trustForm = (p: Project) => {
      const tp = p.trustPolicy;
      const defaultAllowed = new Set(tp?.allowedSources ?? p.sources);
      const defaultTargets = new Set(tp?.targetSessions ?? []);
      return `<form id="projectTrustForm" class="project-trust-form" data-trust-project="${h(p.id)}">
        <h4>${h(zh ? `配置项目信任策略 · ${p.title}` : `Configure trust policy · ${p.title}`)}</h4>
        <p>${h(bi(
          "Explicitly grants bounded read access from selected project sources to chosen local sessions. Every read is still logged in access history, and you can revoke it in one click.",
          "显式向指定本地会话授予所选项目来源的限时只读权限。每次读取均记录在访问审计中，支持随时一键撤销。",
        ))}</p>
        ${
          p.sources.length
            ? `<fieldset><legend>${h(bi("Allowed project sources", "允许共享的项目来源"))}</legend>${p.sources
                .map(
                  (id) =>
                    `<label><input type="checkbox" name="allowedSources" value="${h(id)}" ${defaultAllowed.has(id) ? "checked" : ""}>${h(origin(id))}</label>`,
                )
                .join("")}</fieldset>`
            : `<p>${h(bi("Link at least one source to this project before configuring a trust policy.", "请先为该项目关联至少一个来源，再配置信任策略。"))}</p>`
        }
        ${
          eligibleTargets.length
            ? `<fieldset><legend>${h(bi("Target local sessions", "授权读取的目标本地会话"))}</legend>${eligibleTargets
                .map(
                  (s) =>
                    `<label><input type="checkbox" name="targetSessions" value="${h(s.id)}" ${defaultTargets.has(s.id) ? "checked" : ""}>${h(origin(s.id))}</label>`,
                )
                .join("")}</fieldset>`
            : `<p>${h(bi("Connect at least one enabled local session first.", "请先连接至少一个启用的本地会话。"))}</p>`
        }
        <div class="work-row">
          <label>${h(bi("Duration", "有效时长"))}<select name="ttlHours">
            <option value="1">${h(bi("1 hour", "1 小时"))}</option>
            <option value="4">${h(bi("4 hours", "4 小时"))}</option>
            <option value="24" selected>${h(bi("24 hours", "24 小时"))}</option>
            <option value="72">${h(bi("3 days", "3 天"))}</option>
            <option value="168">${h(bi("7 days", "7 天"))}</option>
          </select></label>
          <label>${h(bi("Purpose (optional)", "用途说明（可选）"))}<input name="objective" maxlength="256" value="${h(tp?.objective ?? "")}" placeholder="${h(bi("e.g. Cross-session project review", "例如：跨会话项目协同复核"))}"></label>
        </div>
        <div class="work-row">
          ${button("cancel-trust-policy", tr("Cancel"))}
          <button type="submit" class="button primary" ${p.sources.length && eligibleTargets.length ? "" : "disabled"}>${h(bi("Save trust policy", "保存信任策略"))}</button>
        </div>
      </form>`;
    };
    return `<p>${tr("Group sessions and conversations for search. Linking a source grants no additional access.")}</p>
      <form id="contextForm" data-edit="${h(edit?.id ?? "")}"><label>${tr("Project name")}<input name="title" required maxlength="128" value="${h(edit?.title ?? "")}"></label>
      <fieldset><legend>${tr("Sources")}</legend>${sources()
        .map(
          (s) =>
            `<label><input type="checkbox" name="sources" value="${h(s.id)}" ${edit?.sources.includes(s.id) ? "checked" : ""}>${h(s.title)}</label>`,
        )
        .join("")}</fieldset>
      <button class="button primary">${edit ? tr("Save changes") : tr("Create project")}</button></form>
      ${activeProjects
        .map((p) => {
          const tp = p.trustPolicy;
          const activeTp = Boolean(tp && !tp.revokedAt && Date.parse(tp.expiresAt) > Date.now());
          return `<div class="project-card context-separator" data-project-card="${h(p.id)}">
            <div class="work-row">
              <div><strong>${h(p.title)}</strong><small>${plural(p.sources.length, "source")}</small>${trustSummary(p)}</div>
              <div class="work-row">
                ${button("trust-policy", bi(activeTp ? "Edit trust policy" : "Trust policy", activeTp ? "编辑信任策略" : "信任策略"), p.id)}
                ${activeTp ? button("revoke-trust-policy", bi("Revoke trust policy", "一键撤销信任"), p.id) : ""}
                ${button("edit", tr("Edit"), p.id)}
                ${button("archive", tr("Archive"), p.id)}
              </div>
            </div>
            ${trustProjectId === p.id ? trustForm(p) : ""}
          </div>`;
        })
        .join("")}`;
  }
  function handoffForm(selected: ReadonlyMap<string, Entry>, source: string, ids: string[], learning: boolean) {
    const selectedOnly = selected.size > 0 && (!source || ids.length !== 1 || ids[0] !== source);
    return `<form id="contextForm" data-share="yes"><strong>${language() === "zh-CN" ? "来源" : "From"} ${h(scopeName(selected.size ? ids : [source]))}</strong>
      <label>${tr("Recipient")}<select required name="recipient">${option("", tr("Choose a reader"))}${sessionOptions()}</select></label>
      <label>${tr("What should the reader check?")}<input name="objective" required maxlength="512"></label>
      ${selectedOnly ? `<input type="hidden" name="scope" value="refs"><p>${language() === "zh-CN" ? `已选 ${selected.size} 条记录 · 固定范围` : `${selected.size} selected ${selected.size === 1 ? "record" : "records"} · fixed selection`}</p>` : `<label>${tr("Share")}<select name="scope">${selected.size ? option("refs", language() === "zh-CN" ? `已选 ${selected.size} 条记录` : selected.size + " selected records") : ""}${option("time", tr("Time range (local time)"))}${option("all", tr("Current indexed source"))}${option("live", tr("All records including future additions"))}</select></label>`}
      <div class="work-row" id="window" ${selected.size ? "hidden" : ""}><label>${tr("From")}<input name="from" type="datetime-local"></label><label>${tr("Until (exclusive)")}<input name="until" type="datetime-local"></label></div>
      <label><input type="checkbox" name="once" checked> ${tr("One handoff only")}</label>
      ${
        selected.size === 1 && ![...selected.values()][0]?.sourceClipped && learning
          ? `<label id="learnConsent" hidden><input type="checkbox" name="allowLearning"> ${tr("Allow this exact record as a learning source for the selected reader. Persistent use requires separate approval.")}</label>`
          : ""
      }
      ${[...selected.values()].some(e => e.sourceClipped) ? `<small>${tr("This selection includes a partial record. Only the available text can be shared. Index the original conversation to recover the rest.")}</small>` : ""}
      ${selectedOnly ? "" : `<small>${tr("Choose up to 128 individual records or a range containing up to 10,000 records.")}</small>`}
      <label>${tr("Expires (local time, optional)")}<input type="datetime-local" name="expires"></label>
      <div class="work-row">${button("back", tr("Back"))}<button class="button primary">${tr("Preview access")}</button></div>
    </form>`;
  }
  function previewMarkup(selection: Selection, result: Preview, selected: ReadonlyMap<string, Entry>, ids: string[]) {
    return `<section class="work-step"><strong>${h(scopeName(ids))} → ${h(origin(selection.recipient))}</strong>
      ${ids.length > 1 ? `<details class="review-sources"><summary>${tr("Check sources")}</summary>${ids.map((id) => `<div>${h(origin(id))} · ${Array.from(selected.values()).filter((e) => e.source === id).length}</div>`).join("")}</details>` : ""}
      <p>${h(selection.objective)}</p><p>${selection.oneTime ? tr("One handoff") : tr("Ongoing read access")} · ${plural(result.count, "record")}${language() === "zh-CN" ? (selection.includeFuture ? "，含后续新增记录。不含附件。" : " · 固定范围。不含附件。") : (selection.includeFuture ? " plus future additions" : " · fixed selection") + ". Attachments excluded."} ${selection.allowLearning ? tr("Learning allowed for this record.") : tr("Read only.")}</p>
      <small>${tr("No sessions will be woken. Long records are previewed as excerpts.")}</small>
      ${result.excluded ? `<p role="note" class="decision-warning">${language() === "zh-CN" ? `预览已排除 ${result.excluded} 条受限记录。${selection.includeFuture ? "若权限发生变化，持续授权可能包含这些记录。" : ""}` : `${result.excluded} restricted ${result.excluded === 1 ? "record is" : "records are"} excluded from this preview.${selection.includeFuture ? " Ongoing access can include them if permissions change." : ""}`}</p>` : ""}
      ${result.historical && result.count > result.sample.length ? `<p role="note" class="decision-warning">${language() === "zh-CN" ? `${result.historical} 条回答仅供查阅历史。使用前请核对当前证据。` : `${result.historical} ${result.historical === 1 ? "answer is" : "answers are"} for history only. Check the current evidence before relying on the result.`}</p>` : ""}
      ${result.clipped && result.count > result.sample.length ? `<p role="note" class="decision-warning">${language() === "zh-CN" ? `所选记录中有 ${result.clipped} 条不完整，只能共享已有文本。` : `Partial records in this selection · ${result.clipped}. Only the available text can be shared.`}</p>` : ""}
      <div id="reviewEntries"></div>
      ${result.nextOffset ? button("morePreview", tr("Review more"), String(result.nextOffset)) : ""}</section>
      <div class="work-row">${button("editShare", tr("Back"))}${selection.refs && selection.refs.length <= 8 ? button("export", tr("Save excerpts only")) : ""}${button("publish", tr("Grant read access"), "", true)}</div>`;
  }
  function plugins(enabledModules: readonly string[], rooms: ReadonlyArray<{ id: string; name: string; trustTopology: string }>) {
    const zh = language() === "zh-CN";
    const activeSet = new Set(enabledModules);
    const builtinCapabilities: Array<{ key: string; title: [string, string]; desc: [string, string] }> = [
      {
        key: "work",
        title: ["Deliverables & review workbench", "交付与独立复核工作台"],
        desc: [
          "Structured work steps, blind/independent review, and formal versioned acceptance.",
          "提供结构化工作步骤、独立/盲审复核与基于版本哈希的正式签收。",
        ],
      },
      {
        key: "context",
        title: ["Cross-session history & handoffs", "跨会话历史检索与受控交接"],
        desc: [
          "Search indexed local sessions and grant time-bounded read access without waking sessions.",
          "在不唤醒会话的前提下检索已索引历史，并按次或限时授予只读交接权限。",
        ],
      },
      {
        key: "memory",
        title: ["Governed local memory", "受治理的本地记忆库"],
        desc: [
          "Save verified decisions with immutable source originals and strict withdrawal safeguards.",
          "基于不可变依据原件记录确认结论，撤回或失效后自动阻断复用。",
        ],
      },
      {
        key: "learning",
        title: ["Verified learning & replay", "受控学习与回放验证"],
        desc: [
          "Test candidate methods on historical replays before adopting them into active rooms.",
          "对候选方法先做历史回放与收益核验，通过门槛后再采用到活跃房间。",
        ],
      },
      {
        key: "agents",
        title: ["Portable agent profiles", "跨宿主可迁移智能体"],
        desc: [
          "Bind versioned agent profiles across local sessions and migrate work cleanly.",
          "为本地会话绑定带版本的智能体配置，实现跨宿主平滑迁移与接续。",
        ],
      },
      {
        key: "sandbox-guard",
        title: ["Local sandbox & verification guard", "本地沙盒校验保护"],
        desc: [
          "Runs automated checks inside an isolated local boundary with minimal read access.",
          "在最小权限本地沙盒边界内运行自动校验脚本，阻断越界读取。",
        ],
      },
    ];
    const activeCaps = builtinCapabilities.filter((c) => activeSet.has(c.key));
    const pairedReaders = current().sources.filter((s) => s.provider === "reader" && s.enabled);
    const sharedRooms = rooms.filter((r) => r.trustTopology !== "personal_team").length;
    const personalRooms = rooms.length - sharedRooms;
    return `<section class="plugins-overview" data-plugins-panel>
      <div class="work-step">
        <div class="work-row">
          <strong>${zh ? "已启用的工作空间内置能力" : "Enabled built-in workspace capabilities"}</strong>
          <span class="work-tag" data-state="completed">${zh ? `${activeCaps.length} 项已启用` : `${activeCaps.length} active`}</span>
        </div>
        <p>${zh
          ? "这些核心能力由本机 Keelbay 服务直接提供，无需额外安装第三方扩展，并受当前房间权限边界保护。"
          : "These core capabilities are built directly into your local Keelbay service and respect every room’s trust boundary."}</p>
        <div class="plugins-list">
          ${activeCaps
            .map(
              (c) => `<article class="plugin-card" data-capability="${h(c.key)}">
                <div class="work-row"><strong>${h(zh ? c.title[1] : c.title[0])}</strong><span class="dlv-chip ok">${zh ? "已启用" : "Enabled"}</span></div>
                <p>${h(zh ? c.desc[1] : c.desc[0])}</p>
              </article>`,
            )
            .join("")}
        </div>
      </div>
      <div class="work-step">
        <div class="work-row">
          <strong>${zh ? "外部插件与第三方连接" : "External plugins & third-party connectors"}</strong>
          <span class="dlv-chip">${pairedReaders.length ? (zh ? `已配对 ${pairedReaders.length} 个外部读者` : `${pairedReaders.length} external reader(s)`) : zh ? "未安装第三方插件" : "No external plugins installed"}</span>
        </div>
        <p>${zh
          ? "Keelbay 默认采用本地零外发架构，当前未加载任何外部第三方插件。若需让其他支持 MCP 的应用以只读方式接入，请在「配对读者」中完成受控配对；房间信任边界可在每个房间的右侧「详情」中查看或调整。"
          : "Keelbay runs local-first with zero third-party plugins loaded by default. To connect another MCP-capable app as a controlled read-only reader, use “Pair a reader”. Room-level trust boundaries can be reviewed in each room’s right-pane Details."}</p>
        <small>${zh
          ? `当前工作空间范围：${rooms.length} 个房间（${sharedRooms} 个共享边界房间 · ${personalRooms} 个个人协同空间）。`
          : `Current workspace scope: ${rooms.length} room(s) (${sharedRooms} shared-boundary · ${personalRooms} personal-team).`}</small>
        <div class="work-row">
          ${button("open-pair-tab", zh ? "前往「配对读者」配置外部接入" : "Configure external access in Pair a reader")}
        </div>
      </div>
    </section>`;
  }
  return { historyForm, indexStatus, removeSources, sources, origin, entryCopy, resultRow, chosenRow, pair, projects, handoffForm, previewMarkup, plugins };
}
