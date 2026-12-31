import { providerLabel } from "./model.js";
import { appendOriginal, setVersionText } from "./original-text.js";
import { api } from "./api.js";
import { escapeHtml as h, toast } from "./format.js";
import type { Overview } from "./context-model.js";
import { agentOptionText, eligible } from "./evaluation.js";
import { bi, labels, language, tr } from "./locale.js";
import { kindLabel } from "./learning-versions.js";
import { ui } from "./state.js";
import "./agents.css";

type Agent = {
  id: string;
  name: string;
  description?: string;
  revision: number;
  history: { versions: string[]; at: string; from?: { agentId: string; revision: number } }[];
};
type Entry = {
  version: string;
  status: keyof typeof states;
  canReview?: boolean;
  trial?: { status: string; checked: number; total: number };
};
type Target = { sessionId: string; entries: Entry[] };
type Library = {
  bindings: (Target & { agentId: string; revision: number })[];
  agents: Agent[];
  options: {
    version: string;
    reader: string;
    kind: string;
    topic?: string;
    content?: string;
    partialQuote?: true;
    available: boolean;
    current: boolean;
    assetId: string;
    scope?: { kind: string; id?: string };
    hasVerifier?: boolean;
  }[];
};
const states = labels({
  available: "Available",
  permission: "Needs access",
  recheck: "Needs a local check",
  ready: "Ready for review",
  unavailable: "Unavailable",
});
const scopes = labels<string>({ session: "Direct conversation", project: "Project", room: "Room", workspace: "Workspace" });
const trials = labels<string>({ pending: "Pending", passed: "Passed", failed: "Failed", cancelled: "Cancelled" });
const messages = labels<string>({
  stale_revision: "Another session changed this agent. Refresh to compare the new version.",
  agent_name_in_use: "Choose a different name for the new agent.",
  unchanged_selection: "The selection is unchanged.",
  already_bound: "This session already has an agent. Refresh to see it.",
  binding_changed: "The session changed. Refresh and review the current connection.",
  session_changed: "The app connection changed. Refresh to check it again.",
  refresh_required: "Requirements changed. Refresh to see which steps remain.",
  conflicting_asset: "Choose one version of each method. Use only one standing report format per scope.",
  protected_case_missing: "Include all previous protected and failed examples for this session.",
  evaluation_pending: "This check is already running. Review progress in Learning.",
  source_evaluation_overlap: "Choose independent examples. At least one repeats the original evaluation.",
  fresh_cases_for_every_reader: "Include a new independent case for this session.",
  duplicate_evaluation_root: "Each case needs a different original and a different example.",
  training_overlap: "The evaluation needs examples that were not used in training.",
  version_unavailable: "A selected version is no longer available.",
});
const extraMessages: Record<string, [string, string]> = {
  preview_changed: [
    "Access or versions changed since the preview. Review the updated list and confirm again.",
    "预览后权限或版本已发生变化，请重新核对列表后再确认。",
  ],
  method_unavailable: [
    "This method is no longer available for the selected session. Refresh to see the current list.",
    "该方法对当前会话已不可用，请刷新查看最新列表。",
  ],
  format_evaluation_unavailable: [
    "This method has no format verifier. Verify it via Replay in Learning before reusing on another host.",
    "该方法未配置格式校验器，请前往「学习」完成回放验证后再跨宿主复用。",
  ],
  memory_revival_blocked: [
    "This memory was previously withdrawn and cannot be silently restored. Submit revised wording if you want to record a new version.",
    "该条记录此前已被撤回，系统已自动阻止重复恢复；如需重新记录请以新表述提交。",
  ],
  source_changed: [
    "The underlying original changed. Refresh to inspect the current record.",
    "所依赖的原件已变化，请刷新查看最新记录。",
  ],
};
function agentError(code: string): string | undefined {
  if (Object.hasOwn(messages, code)) return messages[code];
  const pair = extraMessages[code];
  return pair ? bi(pair[0], pair[1]) : undefined;
}
const button = (action: string, label: string, primary = false, value = "") =>
  `<button type="button" class="button ${primary ? "primary" : "secondary"}" data-agent="${action}" value="${h(value)}">${h(label)}</button>`;
const option = (key: string, label: string, chosen = false) =>
  `<option value="${h(key)}" ${chosen ? "selected" : ""}>${h(label)}</option>`;
export async function renderAgents(
  body: HTMLElement,
  catalog: Overview,
  actor: string,
  run: (action: () => Promise<unknown>) => Promise<void>,
  reload: (id: string) => Promise<void>,
  history: () => Promise<void>,
  onLearning?: () => Promise<void>,
) {
  const zh = language() === "zh-CN";
  if (!ui.snapshot?.modules?.includes("agents")) {
    body.innerHTML = `<div data-agents-off><p>${zh
      ? "智能层未挂载，Agent 身份管理当前处于停用状态。"
      : "Agent identity management is unavailable while intelligence is disabled."}</p></div>`;
    return;
  }
  const back = button("back", tr("Back"));
  const profile = `<label>${tr("Name")}<input name="name" maxlength="72" required placeholder="${tr("e.g. Finance reviewer")}"></label><label>${tr("Description (optional)")}<input name="description" maxlength="320" placeholder="${tr("For your reference")}"></label>`;
  const data = await api.tool<Library>("agent_overview", {});
  const sources = catalog.sources.filter((s) => s.enabled && s.provider !== "reader");
  const session = sources.find((s) => s.id === actor) ?? sources[0];
  if (!session) {
    body.innerHTML = `<p>${tr("Connect a session to continue an agent.")}</p>`;
    return;
  }
  const who = session.id;
  const label = (id: string) => {
    const s = sources.find((t) => t.id === id);
    if (!s) return tr("Disconnected session");
    const duplicates = sources.filter((t) => s.title === t.title && s.provider === t.provider);
    return s.title + " · " + providerLabel(s.provider) + (duplicates.length > 1 ? " · " + s.nativeIdentity : "");
  };
  const binding = data.bindings.find((t) => t.sessionId === who);
  const active = data.agents.find((a) => a.id === binding?.agentId);
  const methods = new Map(data.options.map((m) => [m.version, m]));
  const target = { sessionId: who, epoch: session.epoch };
  const edition = (a: Agent) => ({ agentId: a.id, expectedRevision: a.revision });
  const members = (a: Agent) =>
    data.bindings
      .filter((b) => b.agentId === a.id)
      .map((b) => h(label(b.sessionId)))
      .join(", ");
  const describe = (key: string) => {
    const m = methods.get(key);
    if (!m?.available) return tr("Unavailable version");
    const type = m.scope?.kind ?? "";
    const scope = scopes[type] ?? type;
    return `<strong data-method-version="${h(key)}" data-version-topic></strong><small>${h(kindLabel(m.kind))}${m.partialQuote ? " · " + tr("Excerpt") : ""} · ${h(scope)} · ${h(label(m.reader))}</small><span data-version-content></span>`;
  };
  const list = (entries: Entry[], actions = false) =>
    entries
      .map((e) => {
        const opt = methods.get(e.version);
        const noVerifier = opt?.hasVerifier === false;
        const permHint =
          actions && e.status === "permission" && !e.canReview
            ? `<small class="agent-hint">${h(bi(
                "Grant read & learning access to this method’s originals in History, then click Review access.",
                "请先在「历史」中为该会话授权此方法所依赖原件的学习权限，再点击「检查权限」。",
              ))}</small>`
            : "";
        const recheckControl =
          actions && e.status === "recheck"
            ? noVerifier
              ? `<small class="agent-hint">${h(bi(
                  "No format verifier. Verify via Replay in Learning before cross-host reuse.",
                  "未配置格式校验器，请前往「学习」通过回放验证后再跨宿主复用。",
                ))}</small>${onLearning ? button("learning", bi("Open Learning", "前往学习")) : ""}`
              : (e.trial
                  ? `<small>${h(trials[e.trial.status] ?? e.trial.status)} · ${e.trial.checked}${zh ? "/" : " of "}${e.trial.total}</small>`
                  : "") +
                (e.trial?.status === "pending"
                  ? button("refresh", tr("Refresh"))
                  : button("test", tr("Check examples"), false, e.version))
            : "";
        return `<div class="agent-entry"><div>${describe(e.version)}</div>
    <div class="agent-status"><small data-result="${e.status}">${states[e.status]}</small>
    ${actions && e.canReview ? button("source", tr("Review source"), false, e.version) : ""}
    ${permHint}${recheckControl}</div></div>`;
      })
      .join("") || `<p>${tr("No shared methods in this version.")}</p>`;
  const choices = (keys: string[]) => {
    const initial = new Set(keys);
    const options = data.options.filter(
      (m) => m.available && (initial.has(m.version) || (m.reader === who && m.current)),
    );
    return options.length
      ? `<fieldset><legend>${tr("Methods to continue")}</legend>${options.map((m) => `<label class="agent-choice"><input type="checkbox" name="methods" value="${h(m.version)}" ${initial.has(m.version) ? "checked" : ""}><span>${describe(m.version)}</span></label>`).join("")}</fieldset>`
      : `<p>${tr("There are no transferable methods yet. Approved memories and checks can be added later.")}</p>${onLearning ? `<div class="work-row">${button("learning", bi("Approve methods in Learning", "前往「学习」批准方法"))}</div>` : ""}`;
  };
  const root = document.createElement("section");
  root.className = "agent-panel";
  body.replaceChildren(root);
  const show = (s: string) => {
    root.innerHTML = s;
    for (const node of root.querySelectorAll<HTMLElement>("[data-method-version]")) {
      const m = methods.get(node.dataset.methodVersion!)!;
      const content = m.content ? agentOptionText(m.kind, m.content) : m.content;
      setVersionText(node.parentElement!, m.topic?.trim() || kindLabel(m.kind), content);
    }
    const scroller = body.closest<HTMLElement>("dialog, #contextView");
    if (scroller) scroller.scrollTop = 0;
  };
  const mentalModel = `<p class="agent-mental-model" data-agent-mental-model>${h(bi(
    "A session is one live conversation in Codex, Claude, or Antigravity; an agent is a reusable bundle of approved methods and memories that can travel across sessions without merging private histories or permissions.",
    "会话是 Codex、Claude 或 Antigravity 中的一次具体对话；智能体是可跨会话延续的已批准方法与记忆集合，不会合并各会话的私密记录或原有权限。",
  ))}</p>`;
  const main = () =>
    show(`${mentalModel}<div class="agent-picker"><label>${tr("Session")}<select name="session">${sources.map((s) => option(s.id, label(s.id), s.id === who)).join("")}</select></label>
     ${button("history", language() === "zh-CN" ? "选择历史资料分享" : "Choose history to share")}${onLearning ? button("learning", bi("Open Learning", "前往学习")) : ""}</div>
    ${
      active && binding
        ? `<article class="agent-summary"><small>${tr("Connected")} · ${tr("Version")} ${binding.revision}</small>
    <h3>${h(active.name)}</h3>${active.description ? `<p>${h(active.description)}</p>` : ""}
    <small>${members(active)}</small></article>
    ${list(binding.entries, true)}
    <div class="work-row">${button(
      "refresh",
      tr("Review access"),
      binding.entries.some((e) => e.status === "ready"),
    )}${button("change", tr("Update methods"))}</div>
    <details><summary>${tr("Versions and connection")}</summary><p>${tr("Restoring a version affects all connected sessions. New assignments will use it after review.")}</p>
    ${active.revision > 1 ? versions(active, active.revision - 1) + button("restore", tr("Review restore")) : ""}
    <p>${h(bi("Start a separate copy from any version of this agent without affecting other connected sessions.", "从此智能体的任意版本分叉出独立副本，不影响其他已连接会话。"))}</p>${button("branch-active", tr("Start an independent copy"))}
    <p>${tr("Disconnecting stops future supplies from this agent. Existing local permissions and the app’s history stay in place.")}</p>${button("detach", tr("Disconnect agent"))}</details>`
        : `<article class="agent-summary"><small>${tr("Independent session")}</small><h3>${data.agents.length ? tr("Continue an agent") : h(bi("Create your first agent", "创建你的第一个智能体"))}</h3>
    <p>${tr("Bring approved methods into this session. Private conversations and app permissions stay separate.")}</p></article>
    ${
      data.agents.length
        ? `<label>${tr("Agent")}<select name="agent">${data.agents.map((a) => option(a.id, a.name + " · " + tr("Version") + " " + a.revision)).join("")}</select></label>
    <div id="agentEdition"></div>`
        : `<p>${tr("Save this session’s approved methods to use them again in another app.")}</p>`
    }
    ${button("new", tr("Save as a new agent"), !data.agents.length)}`
    }`);
  const versions = (a: Agent, end: number) =>
    `<label>${tr("Starting version")}<select name="revision">${a.history
      .slice(0, end)
      .map((v, k) => option(String(k + 1), tr("Version") + " " + (k + 1) + " · " + new Date(v.at).toLocaleString(language())))
      .reverse()
      .join("")}</select></label>`;
  const field = (key: string) => root.querySelector<HTMLInputElement>('[name="' + key + '"]')?.value.trim();
  const selected = () => data.agents.find((a) => a.id === field("agent"))!;
  const summary = () => {
    const box = root.querySelector("#agentEdition");
    if (!box) return;
    const a = selected(),
      names = members(a);
    box.innerHTML = `<small>${names || tr("No current sessions")}</small><p>${h(a.description ?? "")}</p>
      <div class="agent-path">${button("follow", tr("Continue this agent"), true)}<small>${tr("Follow future updates.")}</small></div>
      <div class="agent-path">${button("branch", tr("Start an independent copy"))}<small>${tr("Choose a version and develop it separately.")}</small></div>`;
  };
  const home = () => {
    main();
    summary();
  };
  home();
  const safe = (fn: () => Promise<unknown>) =>
    run(async () => {
      try {
        await fn();
      } catch (e) {
        if (e instanceof Error) {
          const mapped = agentError(e.message);
          if (mapped) {
            const wrapped = new Error(mapped);
            (wrapped as Error & { rawCode?: string }).rawCode = e.message;
            throw wrapped;
          }
        }
        throw e;
      }
    });
  let confirmAgentAction: () => Promise<unknown>;
  const review = async (operation: { action: string } & Record<string, unknown>, title: string, note: string) => {
    const result = await api.tool<{ preview: string; targets: Target[] }>("agent_preview", { operation });
    const pending = result.targets.some((t) => t.entries.some((e) => e.status !== "available"));
    const unchangedFollow =
      operation.action === "follow" &&
      Boolean(binding) &&
      result.targets.length === 1 &&
      result.targets[0]!.sessionId === who &&
      JSON.stringify(binding!.entries.map((e) => [e.version, e.status])) ===
        JSON.stringify(result.targets[0]!.entries.map((e) => [e.version, e.status]));
    show(`<h3>${h(title)}</h3><p>${h(note)}</p>
      ${result.targets.map((t) => `<h4>${h(label(t.sessionId))}</h4>${list(t.entries)}`).join("")}
      ${pending ? `<p>${tr("Only available items can be used. You can review the remaining requirements after connecting.")}</p>` : ""}
      <div class="context-footer">${back}${button("confirm", pending ? tr("Confirm with limits") : tr("Confirm"), true)}</div>`);
    confirmAgentAction = async () => {
      await api.tool("agent_apply", { operation, preview: result.preview });
      await reload(who);
      toast(
        unchangedFollow
          ? bi("Already up to date. No changes were needed.", "当前已是最新状态，无需变更。")
          : tr("Agent settings saved"),
      );
    };
  };
  const source = async (version: string) => {
    const { selection, preview, sample } = await api.tool<{
      selection: { refs: string[]; expiresAt?: string };
      preview: string;
      sample: { text: string; truncated: boolean }[];
    }>("agent_source", { ...target, version });
    const original = sample[0]!;
    let value = original.text;
    if (original.truncated) {
      let offset: number | null = 0;
      value = "";
      while (offset !== null) {
        const part: { text: string; nextOffset: number | null } = await api.tool("read", {
          ref: selection.refs[0],
          offset,
        });
        value += part.text;
        offset = part.nextOffset;
      }
    }
    const until = selection.expiresAt && new Date(selection.expiresAt).toLocaleString(language());
    const access = zh
      ? `${label(who)} 将可读取这条记录并用于学习。断开智能体后授权仍然有效，${until ? "到期时间为 " + until : "直到你在「交接」中撤销授权"}。`
      : `${label(who)} will be able to read this record and learn from it. This permission stays until ${until || "you revoke it in Handoffs"}, including after disconnecting the agent.`;
    show(
      `<h3>${tr("Allow one original")}</h3><p>${h(access)}</p><div class="context-copy" data-agent-original></div><div class="context-footer">${back}${button("confirm", tr("Allow this record"), true)}</div>`,
    );
    const idempotencyKey = crypto.randomUUID();
    appendOriginal(root.querySelector("[data-agent-original]")!, value);
    confirmAgentAction = async () => {
      await api.tool("context_grant", { selection, preview, idempotencyKey });
      await reload(who);
      toast(bi(
        "Original access granted. Click Review access → Confirm to activate this method.",
        "原件访问权限已授予。请点击「检查权限」→「确认」以激活该方法。",
      ));
    };
  };
  const test = async (version: string) => {
    const m = methods.get(version)!;
    const topicTitle = m.topic?.trim() || kindLabel(m.kind);
    const examples = await eligible(
      "individual",
      catalog.grants.filter((g) => g.recipient === who && g.allowLearning && g.state === "active"),
      ["individual"],
    );
    const cases = examples.filter(
      (e) =>
        e.labelled &&
        !e.trained &&
        e.kind === m.kind &&
        e.projectId === (m.scope?.kind === "project" ? m.scope.id : undefined),
    );
    show(`<h3>${zh ? `为 ${h(label(who))} 检查 ${h(topicTitle)}` : `Check ${h(topicTitle)} for ${h(label(who))}`}</h3><p>${tr("Use at least three independently labelled examples, including a protected success and an error. Checks run locally during idle time.")}</p>
    ${cases.length >= 3 ? `<fieldset><legend>${tr("Independent examples")}</legend>${cases.map((e) => `<label><input type="checkbox" name="case" value="${h(e.id)}"> ${h(e.objective)}</label>`).join("")}</fieldset>` : `<p>${tr("Allow learning from independent examples in History first.")}</p>`}
    <div class="context-footer">${back}${cases.length >= 3 ? button("confirm", tr("Run local check"), true) : button("history", tr("Open history"))}</div>`);
    confirmAgentAction = async () => {
      const cases = checked("case");
      if (cases.length < 3) throw new Error(tr("Choose three or more independent examples."));
      await api.tool("agent_recheck", { ...target, version, cases });
      await reload(who);
    };
  };
  const checked = (name: string) =>
    Array.from(root.querySelectorAll<HTMLInputElement>('input[name="' + name + '"]:checked'), (e) => e.value);
  const edit = (action: string, fields: string, title: string) =>
    show(
      `<form data-action="${action}"><h3>${h(title)}</h3>${fields}<div class="context-footer">${back}<button class="button primary">${tr("Review")}</button></div></form>`,
    );
  root.onchange = (e) => {
    const el = e.target as HTMLInputElement;
    if (el.name === "session") void safe(() => reload(el.value));
    if (el.name === "agent") summary();
  };
  root.onsubmit = (e) => {
    e.preventDefault();
    e.stopPropagation();
    const action = (e.target as HTMLElement).dataset.action!;
    const name = field("name"),
      description = field("description") || undefined;
    const versions = checked("methods");
    void safe(async () => {
      if ((action === "fork" || action === "create") && !name) {
        throw new Error(bi("Enter a non-empty agent name.", "请输入有效的智能体名称。"));
      }
      if (action === "create" && versions.length === 0) {
        throw new Error(bi(
          "Select at least one approved method before saving a new agent. Approve a memory or method in Learning first.",
          "保存新智能体前请至少勾选一项已批准的方法。请先前往「学习」批准记忆或方法。",
        ));
      }
      if (action === "fork")
        return review(
          { action, ...target, ...edition(selectedAgent), revision: Number(field("revision")), name, description },
          (zh ? "创建 " : "Start ") + name,
          zh ? `此分支将独立于 ${selectedAgent.name} 演进。` : "This copy will evolve separately from " + selectedAgent.name + ".",
        );
      if (action === "adopt")
        return review(
          { action, ...target, ...edition(active!), versions },
          (zh ? "更新 " : "Update ") + active!.name,
          tr("This changes the selection for every connected session. Work already assigned keeps its version."),
        );
      return review(
        { action, ...target, name, description, versions },
        (zh ? "保存 " : "Save ") + name,
        tr("You can continue these methods in another session after reviewing its access."),
      );
    });
  };
  let selectedAgent: Agent;
  root.onclick = (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-agent]");
    if (!btn) return;
    const action = btn.dataset.agent!;
    void safe(async () => {
      switch (action) {
        case "history":
          return history();
        case "learning":
          return onLearning?.();
        case "back":
          return reload(who);
        case "confirm":
          return confirmAgentAction();
        case "new":
          return edit("create", profile + choices([]), tr("Save this agent"));
        case "branch":
          selectedAgent = selected();
          return edit("fork", versions(selectedAgent, selectedAgent.revision) + profile, tr("Start an independent copy"));
        case "branch-active":
          selectedAgent = active!;
          return edit("fork", versions(selectedAgent, selectedAgent.revision) + profile, tr("Start an independent copy"));
        case "change":
          return edit("adopt", choices(active!.history.at(-1)!.versions), (zh ? "选择方法 " : "Select methods for ") + active!.name);
        case "refresh":
        case "follow": {
          const a = active ?? selected();
          return review(
            { action: "follow", ...edition(a), ...target },
            (zh ? "延续 " : "Continue ") + a.name + " · " + tr("Version") + " " + a.revision,
            tr("Review which methods this session can use. New permissions always need a separate decision."),
          );
        }
        case "restore":
          return review(
            { action, ...edition(active!), revision: Number(field("revision")) },
            (zh ? "恢复 " : "Restore ") + active!.name,
            tr("Apply this selection as a new version. Existing assignments will keep their versions."),
          );
        case "detach":
          return review(
            { action, ...edition(active!), ...target },
            (zh ? "断开 " : "Disconnect ") + active!.name,
            zh ? `停止向 ${label(who)} 供给内容。应用中的原有权限和历史记录仍会保留。依赖此连接的工作可能会暂停。` : "Stop supplies to " +
              label(who) +
              ". This keeps existing permissions and history in the app. Work that depends on the connection may pause.",
          );
        case "source":
          return source(btn.value);
        case "test":
          return test(btn.value);
      }
    });
  };
}
