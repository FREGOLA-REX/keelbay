import { escapeHtml as h } from "./format.js";
import { bi } from "./locale.js";
import type { Learning, Route } from "./learning-model.js";

const local = bi;
const roleNames: Record<string, [string,string]> = {
  verify: ["Original verification", "原件核验"],
  memory_backfill: ["Review earlier messages", "回顾历史消息"],
  memory_maintenance: ["Memory review", "记忆整理"],
  blind_draft: ["Independent first draft", "独立首稿"],
  learning_evaluator: ["Review failed work", "分析失败原因"],
  learning_study: ["Research", "研究"],
  review: ["Proposal review", "提案初审"],
  replay_execution: ["Replay execution", "回放执行"],
  replay_judge: ["Blind judge", "回放盲评"],
  adoption_reflection: ["Adoption reflection", "采用后反思"],
};

export function modelRole(role: string) {
  return Object.hasOwn(roleNames, role) ? local(...roleNames[role]!) : undefined;
}

export function modelSettings(state: Learning) {
  const p = state.policy;
  const mode = (key: "backfill" | "maintenance", label: string) =>
    `<label>${label}<select name="${key}">${[
      ["off", local("Off", "关闭")],
      ["shadow", local("Review only", "影子评审")],
      [
        "on",
        key === "backfill"
          ? local("Auto-admit low-risk / confirm high-risk", "低风险自动生效 · 高风险待确认")
          : local("Auto-apply lossless / confirm high-risk", "无损自动落地 · 高风险待确认"),
      ],
    ]
      .map(([v, name]) => `<option value="${v}" ${p[key] === v ? "selected" : ""}>${name}</option>`)
      .join("")}</select></label>`;
  const route = (role: string, choices: Route[]) => `<label>${modelRole(role) ?? h(role)}
    <select name="route-${h(role)}"><option value="">${local("Off", "关闭")}</option>
    ${choices.map(r => `<option value="${h(r.model)}" ${r.model === p.models?.bindings[role]?.model ? "selected" : ""}>
      ${h(r.provider)} · ${h(r.model)} · ${h(r.effort)}</option>`).join("")}</select></label>`;
  return `<details data-intelligence-settings><summary>${local("Model destinations and limits","模型去向与预算")}</summary>
    <p>${local("Each role is off until assigned. Changing a route or disabling a mode cancels only affected jobs; pausing evolution leaves memory capture running. Unknown usage stays reserved.",
    "未配置的角色保持关闭。更改路由或关闭模块仅取消受影响的任务；仅暂停方法进化不会中断记忆捕获。未知消耗仍占用预算。")}</p>
    <div class="work-row">${mode("backfill", modelRole("memory_backfill")!)}${mode("maintenance", modelRole("memory_maintenance")!)}</div>
    ${Object.entries(state.roleRoutes).map(([name, choices]) => route(name, choices)).join("")}
    <div class="work-row">
      <label>${local("Daily calls","每日调用上限")}<input required type="number" name="calls" min="0" max="1000" value="${p.models?.dailyCalls ?? 300}"></label>
      <label>${local("Calls per request","每个请求上限")}<input required type="number" name="perRoot" min="1" max="100" value="${p.models?.perRoot ?? 64}"></label>
      <label>${local("Seconds per call","每次秒数上限")}<input required type="number" name="timeout" min="5" max="600" value="${p.models?.timeoutSeconds ?? 180}"></label>
    </div>
    <label><input type="checkbox" name="semantic" ${p.semantic ? "checked" : ""} ${state.semanticAvailable ? "" : "disabled"}>
      ${state.semanticAvailable
        ? local("Use local hybrid semantic search", "开启本地混合语义检索")
        : local("Keyword search ready (optional local semantic search not enabled)", "关键词检索已就绪（可选本地语义检索未启用）")}</label>
    ${!state.semanticAvailable ? `<details class="tech-details"><summary>${local("Technical details", "技术详情")}</summary><small>${
      state.readiness?.semantic.reason === "missing_mlx_python"
        ? local("Optional hybrid search requires a local semantic Python runtime.", "如需启用混合语义检索，请配置本地语义检索 Python 环境。")
        : local("Optional hybrid search requires installing the local embedding model cache.", "如需启用混合语义检索，请先安装本地向量模型缓存。")
    }</small></details>` : ""}
    </details>`;
}

export function selectedModels(state: Learning, data: FormData) {
  const bindings: Record<string,Route> = {};
  for (const [role, routes] of Object.entries(state.roleRoutes)) {
    const selected = routes.find(r => r.model === data.get("route-" + role));
    if (selected) bindings[role] = selected;
  }
  return {
    models: Object.keys(bindings).length ? { bindings, dailyCalls: Number(data.get("calls")),
      perRoot: Number(data.get("perRoot")), timeoutSeconds: Number(data.get("timeout")) } : null,
    backfill: data.get("backfill"), maintenance: data.get("maintenance"),
    semantic: state.semanticAvailable ? data.has("semantic") : !!state.policy.semantic,
  };
}
