import { backgroundJobs, describe, pendingJob } from "./learning-jobs.js";
import { groupDecision } from "./asset-group.js";
import { researchOptions, learningActions, memoryOptions, methodRequirements, requirements, sampleSufficiencyHtml } from "./learning-actions.js";
import { modelSettings, selectedModels } from "./learning-settings.js";
import { materialCount } from "./team-inputs.js";
import { appendOriginal } from "./original-text.js";
import { confirmAction } from "./confirm-dialog.js";
import { action, bindVersions, kindLabel, confirmationReasonLabel } from "./learning-versions.js";
import { labels, language, tr } from "./locale.js";
import { isEvolvable, type Learning } from "./learning-model.js";
import { evaluations, sourceOption } from "./evaluation.js";
import { api } from "./api.js";
import type { Overview } from "./context-model.js";
import { escapeHtml as h, toast } from "./format.js";
import { ui } from "./state.js";

const option = (value: string, label: string) => `<option value="${h(value)}">${h(label)}</option>`;
const checked = (yes: boolean) => (yes ? "checked" : "");
const reasons = labels<string>({
  invalid_individual_sample: "Mark the outcome of each original that does not already include one.",
  invalid_training_draft: "Use structured results or reports with headings, all of the same kind.",
  positive_and_negative_required: "Include a good result and one that should be flagged.",
  condition_not_supported: "The new comparisons do not support this condition. Keep the current team.",
  source_training_overlap: "Use the new team’s own comparisons for learning.",
  evaluation_pending: "Another comparison for this team is still running.",
  source_evaluation_overlap: "Choose independent cases outside the source team’s evaluation.",
  independent_agents_required:
    "Each author and reviewer must represent a different agent and native conversation.",
  different_team_required: "Choose a different room, reviewer or set of authors.",
  transfer_unavailable: "The source team’s evidence is no longer available.",
  project_boundary: "Choose examples from one project that includes this room.",
  joint_transfer_required: "This change needs a new check for the target reviewer.",
  ambiguous_team_rule: "Several changes fit equally well. Add a comparison that distinguishes them.",
  insufficient_team_evidence: "No single change fixes the missed cases without harming good results.",
  contrasting_team_cases_required: "Use two missed comparisons and one that already worked.",
  invalid_team_case: "Choose scored team comparisons with known outcomes.",
  independent_score_required: "These originals are missing independent team scores.",
  training_overlap: "Keep evaluation examples separate from learning examples.",
  outcome_already_recorded: "This example already has an outcome. Use the original as recorded.",
  equal_attempt_budget_required: "Choose comparisons with the same members and equal attempts.",
  independent_owner_case_required: "Use independent originals from your own messages.",
  independent_reviewer_required: "The reader needs to be separate from the authors.",
  incomplete_share: "Every reader needs access to every selected original.",
  invalid_scope: "Choose examples for one reader or select a shared scope.",
  fresh_cases_for_every_reader: "Include three examples per reader, with at least one new example for each.",
  duplicate_training_case: "Choose different requests with distinct examples.",
  outside_team_topic: "Every comparison must cover the topic.",
});
const modes = ["memory", "individual", "team"] as const;
let suggestionsDeferred = false;

export async function renderLearning(
  body: HTMLElement,
  catalog: Overview,
  run: (fn: () => Promise<unknown>) => Promise<void>,
  reload: () => Promise<void>,
  openWork: (roomId: string, workId: string) => void,
) {
  const zh = language() === "zh-CN";
  if (!ui.snapshot?.modules?.includes("learning")) {
    body.innerHTML = `<div class="learning-pane" data-intelligence-off>
      <section class="learning-section" data-learning-disabled>
        <h3>${zh ? "本次启动已禁用学习" : "Learning is disabled for this session"}</h3>
        <p>${zh ? "本次启动已停用自动记忆、方法改进、语义检索和后台模型调用。下次正常启动时会恢复已保存的设置。"
          : "Automatic memory, method improvement, semantic search and background model calls are off for this session. Your saved settings return on the next normal start."}</p>
      </section></div>`;
    return;
  }
  const state = await api.tool<Learning>("learning_overview", {});
  const p = state.policy;
  const verification = p.models?.bindings.verify;
  const label = (id: string, fallback = id) =>
    catalog.sources.find((s) => s.id === id)?.title ??
    catalog.conversations.find((c) => c.id === id)?.title ??
    catalog.projects.find((x) => x.id === id)?.title ??
    fallback;
  const grantsById = new Map(catalog.grants.map((g) => [g.id, g]));
  const source = (id: string) => {
    const g = grantsById.get(id);
    return g
      ? (g.projectId ? h(label(g.projectId)) + " · " : "") +
          h(g.objective) +
          " · " +
          h(g.sources.map(id => label(id)).join(", ")) +
          " → " +
          h(label(g.recipient))
      : tr("Unavailable");
  };
  const grants = catalog.grants.filter((g) => g.allowLearning && g.state === "active");
  const rooms = catalog.conversations.filter((c) => c.kind === "room");
  const choices = modes.filter((name) => ui.snapshot?.modules?.includes(name));
  const evaluation = await evaluations(state, grants, rooms, source, label);
  const versions = new Map(state.versions.map((v) => [v.id, v]));
  const hasEvolution = p.enabled.includes("individual") || p.enabled.includes("team");
  const evolutionPaused = !!(p.paused || p.evolutionPaused);
  const memoryCount = state.versions.filter((v) => !isEvolvable(v)).length;
  const evolutionCount = state.versions.filter((v) => isEvolvable(v)).length;
  const showMemory = p.enabled.includes("memory") || memoryCount > 0;
  const showEvolution = hasEvolution || evolutionCount > 0;
  const semanticBadge = p.semantic && state.semanticAvailable
    ? (zh ? "本地混合语义检索已就绪" : "Local hybrid semantic search ready")
    : (zh ? "本地关键词检索已就绪 · 可选语义检索未启用" : "Local keyword search ready · Optional semantic search not enabled");
  const semanticTechHint = p.semantic && state.semanticAvailable
    ? ""
    : state.readiness?.semantic.reason === "missing_mlx_python"
      ? (zh ? "需配置本地语义检索 Python 环境以开启混合语义检索。" : "Configure a local semantic Python runtime to enable optional hybrid search.")
      : (zh ? "安装本地向量模型缓存后可自动开启混合语义检索。" : "Install the local embedding cache to enable optional hybrid search.");
  const statusLine = !p.enabled.length
    ? tr("Learning is off")
    : [
        p.enabled.includes("memory")
          ? (p.autoCapture
            ? (zh ? "自动记忆已开启" : "Automatic memory enabled")
            : (zh ? "记忆已开启" : "Memory enabled"))
          : "",
        hasEvolution
          ? (evolutionPaused
            ? (zh ? "方法进化已暂停" : "Evolution paused")
            : (zh ? "空闲时改进方法" : "Method improvement on idle"))
          : "",
      ].filter(Boolean).join(" · ");
  const scopeKindLabel = (kind: string) => {
    const map: Record<string, [string, string]> = {
      session: ["Session", "会话"],
      project: ["Project", "项目"],
      room: ["Room", "房间"],
      workspace: ["Workspace", "工作区"],
      personal: ["Personal", "个人"],
    };
    const pair = map[kind];
    return pair ? (zh ? pair[1] : pair[0]) : kind;
  };
  const mechanismStatusLabel = (status: string) => {
    const map: Record<string, [string, string]> = {
      pooling: ["Pooling cases", "汇集样本中"],
      ready: ["Ready", "就绪待研究"],
      waiting_for_evidence: ["Waiting for evidence", "等待证据"],
      studying: ["Studying", "研究中"],
      resting: ["Resting", "冷却中"],
      resolved: ["Resolved", "已解决"],
      candidate: ["Candidate", "候选"],
      active: ["Active", "生效中"],
      paused: ["Paused", "已暂停"],
      retired: ["Retired", "已退役"],
    };
    const pair = map[status];
    return pair ? (zh ? pair[1] : pair[0]) : status;
  };
  const mechanismLayerLabel = (layer: string) => {
    const map: Record<string, [string, string]> = {
      individual: ["Individual skill", "个人技能"],
      team: ["Team rule", "团队协作"],
      memory: ["Memory", "记忆"],
      platform: ["Platform", "平台"],
    };
    const pair = map[layer];
    return pair ? (zh ? pair[1] : pair[0]) : layer;
  };
  const disabledScopes = new Set(p.captureDisabledScopes ?? []);
  const captureScopes = [
    ...rooms.map((r) => ({ key: `room:${r.id}`, rawId: r.id, label: (zh ? "房间 · " : "Room · ") + r.title })),
    ...catalog.projects.filter((x) => !x.archived).map((x) => ({ key: `project:${x.id}`, rawId: x.id, label: (zh ? "项目 · " : "Project · ") + x.title })),
    ...catalog.sources.filter((s) => s.enabled && s.provider !== "reader").map((s) => ({ key: `session:${s.id}`, rawId: s.id, label: (zh ? "原生会话 · " : "Native · ") + s.title })),
  ];
  const isScopeDisabled = (sc: { key: string; rawId: string }) => disabledScopes.has(sc.key) || disabledScopes.has(sc.rawId);
  const activeCaptureCount = captureScopes.filter((sc) => !isScopeDisabled(sc)).length;
  const mechanisms = state.mechanisms ?? [];
  const platformIssues = state.platformIssues ?? [];
  const fallbacks = state.fallbacks ?? [];
  const diagnostics = state.diagnostics ?? [];
  const probeAudit = state.probeAudit;
  const codexHintRaw = state.readiness?.hosts?.codexHint;
  const codexHint = codexHintRaw
    ? zh
      ? "检测到 Codex CLI，但尚未配置独立隔离授权凭证（仅在隔离边界内启用）。"
      : "Codex CLI detected, but isolated credentials are not yet configured (isolated auth boundary active)."
    : undefined;
  const causeLabel = (cause: string) => {
    const map: Record<string, [string, string]> = {
      platform: ["Platform limit", "平台限制"],
      permissions: ["Permission boundary", "权限边界"],
      memory: ["Memory", "记忆"],
      practice: ["Personal method", "个人方法"],
      team: ["Team workflow", "团队协作"],
      uncertain: ["Needs review", "待核查"],
      none: ["Other", "其他"],
    };
    return map[cause]?.[zh ? 1 : 0] ?? cause.replaceAll("_", " ");
  };
  const pendingModelAuth = Boolean(state.readiness?.pendingModelAuthorization);
  const modelsAuthorized = Boolean(p.models);
  const memoryOwnerRetry = state.memoryOwnerRetry ?? [];
  const memories = state.versions.filter(v => !isEvolvable(v));
  const activeCount = memories.filter(v => v.active && v.status === "current").length;
  const awaitingCount = memories.filter(v => v.status === "candidate").length;
  const autoMemCount = memories.filter((v) => v.active && v.status === "current" && v.admission === "auto").length;
  const highRiskCount = memories.filter((v) => v.status === "candidate" && !!v.confirmationReason).length;
  const pendingMem = state.jobs.some((j) => pendingJob(j) && j.mode === "memory");
  const pendingEvo = state.jobs.some((j) => pendingJob(j) && j.mode !== "memory");
  const laneStatus = p.paused
    ? tr("Background paused")
    : pendingMem
      ? `${zh ? "记忆通道" : "Memory lane"} · ${describe(state.lanes?.memory.constraint?.reason ?? "scheduled")}`
      : evolutionPaused && pendingEvo
        ? zh ? "方法进化已暂停" : "Evolution paused"
        : pendingEvo
          ? `${zh ? "进化通道" : "Evolution lane"} · ${describe(state.lanes?.evolution.constraint?.reason ?? state.constraint?.reason ?? "scheduled")}`
          : tr("No pending jobs");
  const mechanismOwnerLabel = (m: NonNullable<Learning["mechanisms"]>[number]) =>
    m.layer === "team"
      ? `${zh ? "团队" : "Team"} · ${m.scopeId ? label(m.scopeId) : m.actor.slice(0, 8)}`
      : label(m.actor);
  const dailyBudgetParts: string[] = [];
  if (!modelsAuthorized) {
    dailyBudgetParts.push(
      zh
        ? "本地检索可用，尚未授权后台模型调用。"
        : "Local search is available. Background model calls are not authorized.",
    );
  } else {
    if (state.dailyCallsLimit !== undefined) {
      dailyBudgetParts.push(
        zh
          ? `模型额度 ${state.dailyCallsUsed ?? 0}/${state.dailyCallsLimit}`
          : `Model calls ${state.dailyCallsUsed ?? 0}/${state.dailyCallsLimit}`,
      );
    }
    if (state.dailyCallsBreakdown) {
      const bd = state.dailyCallsBreakdown;
      const realCap = state.realCalibrationDailyCap ?? 0;
      const memFloor = state.memoryReservedFloor ?? 0;
      dailyBudgetParts.push(
        zh
          ? `常规 ${bd.normal} · 校准 ${bd.calibration} · 真实A/A ${bd.realCalibration}${realCap ? `/${realCap}` : ""} · 探针 ${bd.probes} · 重试 ${bd.retries}${memFloor ? ` · 记忆保底 ${memFloor}` : ""}`
          : `Regular ${bd.normal} · calibration ${bd.calibration} · real A/A cases ${bd.realCalibration}${realCap ? `/${realCap}` : ""} · probes ${bd.probes} · retries ${bd.retries}${memFloor ? ` · reserved for memory ${memFloor}` : ""}`,
      );
    }
  }
  const evolveDisabledReason = evolutionPaused
    ? (zh ? "方法进化已暂停，请先恢复后再执行" : "Evolution is paused; resume before running")
    : !modelsAuthorized
      ? (zh ? "请先授权启用后台模型路由" : "Authorize outbound model bindings first")
      : "";
  const memoryFlushDisabledReason = !modelsAuthorized
    ? (zh ? "请先授权启用后台模型路由" : "Authorize outbound model bindings first")
    : "";
  type PendingItem = { scopeKey: string; scopeTitle: string; title: string; detail: string; versionId?: string };
  const scopeInfo = (sc: { kind: string; id?: string }): [string, string] => {
    if (sc.kind === "workspace") return ["workspace", tr("Workspace")];
    if (sc.kind === "project" && sc.id) return [`project:${sc.id}`, `${tr("Project")} · ${label(sc.id)}`];
    if (sc.kind === "room" && sc.id) return [`room:${sc.id}`, `${tr("Room")} · ${label(sc.id)}`];
    return [`session:${sc.id ?? "private"}`, sc.id ? `${tr("Private")} · ${label(sc.id)}` : tr("Private")];
  };
  const pendingItems: PendingItem[] = [
    ...state.versions
      .filter((v) => v.status === "candidate")
      .map((v) => {
        const [scopeKey, scopeTitle] = scopeInfo(v.scope);
        return {
          scopeKey,
          scopeTitle,
          title: v.topic ?? v.id.slice(0, 8),
          detail: `${kindLabel(v.kind)}${v.confirmationReason ? ` · ${confirmationReasonLabel(v.confirmationReason, zh)}` : ""}`,
          versionId: v.id,
        };
      }),
    ...platformIssues
      .filter((pi) => !pi.resolvedAt)
      .map((pi) => ({
        scopeKey: "workspace",
        scopeTitle: tr("Workspace"),
        title: causeLabel(pi.cause),
        detail: pi.finding,
      })),
    ...state.versions.flatMap((v) =>
      (v.recurrenceAudit?.pendingReviewQueue ?? []).map((pr) => {
        const [scopeKey, scopeTitle] = scopeInfo(v.scope);
        return {
          scopeKey,
          scopeTitle,
          title: v.topic ?? v.id.slice(0, 8),
          detail: pr.finding,
          versionId: v.id,
        };
      }),
    ),
  ];
  const pendingByScope = new Map<string, { scopeTitle: string; items: PendingItem[] }>();
  for (const item of pendingItems) {
    const bucket = pendingByScope.get(item.scopeKey) ?? { scopeTitle: item.scopeTitle, items: [] };
    bucket.items.push(item);
    pendingByScope.set(item.scopeKey, bucket);
  }
  const scopeRank = (k: string) => (k === "workspace" ? 0 : k.startsWith("project:") ? 1 : k.startsWith("room:") ? 2 : 3);
  const pendingGroups = [...pendingByScope.entries()].sort((a, b) => scopeRank(a[0]) - scopeRank(b[0]) || a[0].localeCompare(b[0]));
  const renderPendingSuggestionsBody = () =>
    `<div class="work-row"><button type="button" class="button secondary" data-defer-suggestions aria-pressed="${suggestionsDeferred ? "true" : "false"}">${suggestionsDeferred
      ? (zh ? "展开已暂缓建议" : "Show deferred suggestions")
      : (zh ? "稍后再看（本次会话暂缓）" : "Defer for now (this session)")}</button></div>` +
    (suggestionsDeferred
      ? `<small data-deferred-note>${zh ? "本次会话已暂缓显示待确认建议；下方记忆与进化卡片仍保持直接可见。" : "Pending suggestions are deferred for this session; memory and evolution cards below remain directly visible."}</small>`
      : pendingGroups
          .map(
            ([scopeKey, group]) => `<section class="learning-scope-group" data-suggestion-scope="${h(scopeKey)}">
        <h4>${h(group.scopeTitle)} · ${group.items.length}</h4>
        ${group.items
          .map(
            (item) => `<div class="learning-item suggestion-row"><strong>${h(item.title)}</strong><small>${h(item.detail)}</small>${item.versionId ? action("linked", zh ? "定位卡片" : "View card", item.versionId) : ""}</div>`,
          )
          .join("")}
      </section>`,
          )
          .join(""));
  const pendingSuggestionsHtml = pendingItems.length
    ? `<details class="learning-suggestions" data-pending-suggestions data-deferred="${suggestionsDeferred ? "true" : "false"}">
      <summary>${zh
        ? `待确认建议（${pendingItems.length}）· ${pendingGroups.length} 个范围`
        : `Pending suggestions (${pendingItems.length}) · ${pendingGroups.length} ${pendingGroups.length === 1 ? "scope" : "scopes"}`}</summary>
      <div data-pending-suggestions-body>${renderPendingSuggestionsBody()}</div>
    </details>`
    : "";
  const fallbackRoleLabel = (key: string) => {
    const normalized = key.replace(/^learning:/, "");
    const map: Record<string, [string, string]> = {
      blind_draft: ["Blind draft", "盲写草稿"],
      verify: ["Verification judge", "裁判校验"],
      memory_backfill: ["Memory backfill", "记忆回填"],
      memory_maintenance: ["Memory maintenance", "记忆维护"],
      learning_evaluator: ["Learning evaluator", "进化评估"],
      learning_study: ["Learning study", "技能与规则研究"],
      review: ["Cross review", "交叉审阅"],
      replay_judge: ["Replay judge", "回放裁判"],
      adoption_reflection: ["Adoption reflection", "采纳反思"],
      replay_execution: ["Replay execution", "回放执行"],
      individual_study: ["Individual skill study", "个人技能研究"],
      team_study: ["Team rule study", "团队规则研究"],
      reflection: ["Reflection", "经验反思"],
      replay: ["Replay execution", "回放执行"],
    };
    const pair = map[normalized];
    return pair ? (zh ? pair[1] : pair[0]) : normalized.replaceAll("_", " ");
  };
  const fallbackReasonLabel = (reason?: string) => {
    const map: Record<string, [string, string]> = {
      limit: ["Rate or quota limit", "额度或速率受限"],
      busy: ["Primary model busy", "主模型繁忙"],
      unreachable: ["Primary model unreachable", "主模型不可达"],
      uncertain: ["External state uncertain", "外部状态不确定"],
      auth: ["Authentication failed", "授权或登录异常"],
      other: ["Runtime error", "运行异常"],
    };
    const pair = reason ? map[reason] : undefined;
    return pair ? (zh ? pair[1] : pair[0]) : (zh ? "模型异常" : "Model trouble");
  };
  const formatRoute = (route?: { provider: string; model: string; effort?: string }) =>
    route ? `${route.provider}/${route.model}${route.effort ? `:${route.effort}` : ""}` : (zh ? "主模型" : "Primary");
  const switchedFallbacks = fallbacks.filter((f) => Boolean(f.to));
  const blockedFallbacks = fallbacks.filter((f) => !f.to);
  const fallbackHealthHtml = fallbacks.length
    ? `<aside class="fallback-health-card" data-fallback-health role="status" aria-live="polite">
      <div class="fallback-health-head">
        <strong>${zh ? "模型路由健康状态" : "Model route health"}</strong>
        <span class="fallback-health-counts">${[
          switchedFallbacks.length
            ? (zh ? `临时备用 ${switchedFallbacks.length}` : `Temporary fallback ${switchedFallbacks.length}`)
            : "",
          blockedFallbacks.length
            ? (zh ? `已阻断切换 ${blockedFallbacks.length}` : `Auto-switch blocked ${blockedFallbacks.length}`)
            : "",
        ].filter(Boolean).join(" · ")}</span>
      </div>
      <div class="fallback-health-list">${fallbacks
        .map((f) => {
          const switched = Boolean(f.to);
          const stateKind = switched ? "switched" : "blocked";
          const badge = switched
            ? (zh ? "临时备用路由" : "Temporary fallback")
            : f.reason === "uncertain"
              ? (zh ? "已阻断自动切换" : "Auto-switch blocked")
              : f.reason === "auth"
                ? (zh ? "授权受阻" : "Auth blocked")
                : (zh ? "主模型异常（未切换）" : "Primary trouble (no switch)");
          const routeText = switched
            ? `${formatRoute(f.primary)} → ${formatRoute(f.to)}`
            : formatRoute(f.primary);
          const reasonText = fallbackReasonLabel(f.reason);
          const failureSuffix = f.failures > 0 ? (zh ? ` · 连续 ${f.failures} 次` : ` · ${f.failures}×`) : "";
          const recoveryText = switched
            ? (zh ? "将在下次用户回合自动切回主模型。" : "Automatically switches back to the primary model on the next user turn.")
            : f.reason === "uncertain"
              ? (zh ? "外部执行状态不确定，已停止自动切换与自动重试，请人工核对后再继续。" : "External execution state is uncertain; automatic fallback and replay are stopped until manually verified.")
              : f.reason === "auth"
                ? (zh ? "已停止自动切换，请检查对应宿主登录或授权状态。" : "Automatic fallback is stopped; check host sign-in and credentials.")
                : (zh ? "未触发自动切换，请核对主备模型配置或稍后重试。" : "Automatic fallback not active; check model configuration or retry later.");
          return `<div class="fallback-health-row" data-fallback-key="${h(f.key)}" data-fallback-state="${stateKind}" data-fallback-reason="${h(f.reason ?? "other")}">
            <div class="fallback-health-row-head"><strong>${h(fallbackRoleLabel(f.key))}</strong><span class="work-tag" data-state="${switched ? "needs_recheck" : "failed"}">${h(badge)}</span></div>
            <small class="fallback-health-route">${h(routeText)} · ${h(reasonText)}${h(failureSuffix)}</small>
            <small class="fallback-health-recovery">${h(recoveryText)}</small>
          </div>`;
        })
        .join("")}</div>
    </aside>`
    : "";
  body.innerHTML = `<div class="learning-pane">
 <section class="context-index"><div><strong>${h(statusLine)}</strong>
 ${!modelsAuthorized && dailyBudgetParts.length ? `<small data-daily-budget>${h(dailyBudgetParts[0]!)}</small>` : ""}
 <small role="status" data-job-update>${p.paused || pendingMem || pendingEvo ? laneStatus : ""}</small>
 ${pendingModelAuth ? `<aside role="note" data-pending-model-auth>${action("authorize-models", zh ? "授权启用推荐模型" : "Authorize recommended models", "", true)}
   <small>${zh ? "授权后，后台任务可将材料发送给模型并使用账户额度。" : "Background tasks can then send material to the model and use account credits."}</small></aside>` : ""}
 ${fallbackHealthHtml}
 <details class="learning-detail tech-details" ${codexHint ? "data-codex-hint" : ""}>
   <summary>${zh ? "检索与运行详情" : "Search and runtime details"}${codexHint ? zh ? " · Codex 配置提示" : " · Codex setup" : ""}</summary>
   ${modelsAuthorized && dailyBudgetParts.length ? `<small data-daily-budget>${h(dailyBudgetParts.join(" · "))}</small>` : ""}
   <small>${h(semanticBadge)} · ${zh ? `今日 ${state.spent}/${p.dailySteps} 步` : `${state.spent} of ${p.dailySteps} daily steps`}${state.externalCalls ? ` · ${zh ? `模型调用 ${state.externalCalls}` : `${state.externalCalls} model calls`}` : ""}</small>
   ${semanticTechHint ? `<small>${h(semanticTechHint)}</small>` : ""}
   ${!modelsAuthorized && dailyBudgetParts.length > 1 ? `<small>${h(dailyBudgetParts.slice(1).join(" · "))}</small>` : ""}
   ${codexHint ? `<small>${h(codexHint)}</small>` : ""}
 </details></div>
 <div class="work-row">${!p.enabled.length && choices.length ? `<button type="button" class="button primary" data-setup-learning>${zh ? "设置并开启学习" : "Set up learning"}</button>` : ""}${hasEvolution ? action("toggle-evolution", evolutionPaused ? tr("Resume evolution") : tr("Pause evolution")) : ""}${hasEvolution && !p.paused ? `<button type="button" class="button secondary" data-learning="trigger-evolve"${evolveDisabledReason ? ` disabled title="${h(evolveDisabledReason)}"` : ""}>${zh ? "立即进化" : "Run evolution now"}</button>` : ""}${action("refresh", tr("Refresh"))}</div></section>
 ${sampleSufficiencyHtml(state.sampleEvidence, zh)}
 ${pendingSuggestionsHtml}
 ${showMemory ? `<section class="learning-section" data-section="memory">
   <div class="work-row"><h3>${tr("Memory")}</h3>${p.enabled.includes("memory") && p.autoCapture && !p.paused ? `<button type="button" class="button secondary" data-learning="trigger-memory"${memoryFlushDisabledReason ? ` disabled title="${h(memoryFlushDisabledReason)}"` : ""}>${zh ? "立即沉淀记忆" : "Flush memory now"}</button>` : ""}</div>
   ${memoryOwnerRetry.length ? `<div class="decision-warning" data-memory-retry>${zh ? `${memoryOwnerRetry.length} 组记忆捕获在发送后中断或失败，需手动确认：` : `${memoryOwnerRetry.length} memory capture batch(es) interrupted after send:`} ${memoryOwnerRetry.map((w) => `<span class="work-row"><small>${h(label(w.source, zh ? "来源暂不可用" : "Source unavailable"))} (${w.keys.length})</small>${action("retry-watermark", zh ? "重试" : "Retry", w.watermarkId)}${action("dismiss-watermark", zh ? "忽略" : "Dismiss", w.watermarkId)}</span>`).join("")}</div>` : ""}
   <small>${zh
     ? `生效 ${activeCount} 条，其中自动生效 ${autoMemCount} 条（可一键遗忘）。待审 ${awaitingCount} 条，其中高风险待确认 ${highRiskCount} 条。撤权将清除授权与派生记忆，不物理销毁同房聊天记录。`
     : `${activeCount} active, including ${autoMemCount} auto-active (one-click forget). ${awaitingCount} awaiting review, including ${highRiskCount} high-risk pending confirmation. Revoking clears grants and derived memories without erasing room chat logs.`}</small>
   ${p.enabled.includes("memory") && captureScopes.length ? `<details data-capture-scopes><summary>${zh ? `逐范围自动捕获开关 (${activeCaptureCount}/${captureScopes.length} 开启)` : `Per-scope auto-capture (${activeCaptureCount}/${captureScopes.length} active)`}</summary>
     <form data-scope-capture>${captureScopes.map((sc) =>
       `<label><input type="checkbox" name="activeScope" value="${h(sc.key)}" ${checked(!isScopeDisabled(sc))}> ${h(sc.label)}</label>`).join("")}
     <button class="button secondary">${zh ? "保存捕获范围" : "Save capture scopes"}</button></form></details>` : ""}
   ${p.enabled.includes("memory") ? `<details data-prepare ${memoryCount ? "" : "open"}><summary>${tr("Prepare a memory")}</summary></details>` : ""}
   ${p.enabled.includes("memory") && p.models?.bindings.memory_maintenance && p.maintenance && p.maintenance !== "off"
     ? `<details data-intelligence><summary>${zh ? "审查存量记忆" : "Audit existing memories"}</summary>
       ${state.versions.filter(v => !isEvolvable(v) && v.active).map(v =>
         `<label><input type="checkbox" data-maintain value="${h(v.id)}">${h(v.topic ?? "")} · ${h(scopeKindLabel(v.scope.kind))}</label>`).join("")}
       <button type="button" data-model="maintenance" class="button secondary">${zh ? "核对去向" : "Preview destination"}</button></details>` : ""}
   <section data-versions="memory"></section>
 </section>` : ""}
 ${showEvolution ? `<section class="learning-section" data-section="evolution">
   <h3>${tr("Skills & Team Evolution")}</h3>
   <small>${zh ? "闲时自动或显式触发沉淀个人技能与团队协作规则，支持立即执行与逐条收回；所有进化候选均须确认采用。" : "Idle or explicit proposals for individual skills and team rules, with immediate run and take-back; every RSI candidate requires explicit approval."}</small>
   <details data-calibration-panel><summary>${zh ? "裁判校准与增益门禁" : "Calibration & Gain Gate"}</summary>
     <div class="work-row">
       <button type="button" class="button secondary" data-model="calibration-inspect">${zh ? "查看校准进度" : "Inspect calibration"}</button>
       <button type="button" class="button secondary" data-model="gain-report">${zh ? "查看增益门禁报告" : "View gain report"}</button>
     </div>
   </details>
   ${(mechanisms.length || platformIssues.length) ? `<details data-evolution-ledger><summary>${zh
     ? `机制台账 (${mechanisms.length}) · 平台问题 (${platformIssues.length})`
     : `Mechanism ledger (${mechanisms.length}) · Platform issues (${platformIssues.length})`}</summary>
     ${mechanisms.map((m) => `<div class="learning-item"><strong>${h(m.canonical)}</strong> <span class="work-tag">${h(mechanismStatusLabel(m.status))}</span><small>${h(mechanismLayerLabel(m.layer))} · ${h(mechanismOwnerLabel(m))} · ${m.roots.length}/3${m.emptyStreak ? (zh ? ` · 冷却 ${m.emptyStreak} 轮` : ` · cooled ${m.emptyStreak}×`) : ""}</small>${m.waitingEvidence ? `<small data-waiting-evidence>${zh ? `等待证据：可用留出 ${m.waitingEvidence.availableUnseen}/${m.waitingEvidence.neededUnseen} · 实测对照 ${m.waitingEvidence.realAaCount}` : `Waiting for evidence: holdout ${m.waitingEvidence.availableUnseen}/${m.waitingEvidence.neededUnseen} · baseline checks ${m.waitingEvidence.realAaCount}`}</small>` : ""}</div>`).join("")}
     ${platformIssues.map((pi) => `<div class="learning-item"><strong>${h(causeLabel(pi.cause))}</strong> ${h(pi.finding)}${pi.resolvedAt ? ` <span class="work-tag">${zh ? "已解决" : "Resolved"}</span>` : ` <button type="button" class="button secondary" data-model="resolve-issue" value="platform_issue/${h(pi.id)}/resolved">${zh ? "标记解决" : "Resolve"}</button>`}</div>`).join("")}
   </details>` : ""}
   ${researchOptions(state, grants.map(g => sourceOption(g, source)).join(""))}
   <div id="evaluations">${evaluation.prepare()}</div>
   <section data-versions="evolution"></section>
 </section>` : ""}
 ${!showMemory && !showEvolution ? `<section data-versions></section>` : ""}
 <details data-advanced><summary>${tr("Advanced settings")}</summary>
 <form data-settings>${choices.map((name) => `<label><input name="enabled" type="checkbox" value="${name}" ${checked(p.enabled.includes(name))}> ${describe(name)}</label>`).join("")}
 ${choices.includes("memory") ? `<label><input name="memoryOnRequest" type="checkbox" ${checked(!!p.memoryOnRequest)}> ${tr("When memory is enabled, search only. Do not attach memories to work automatically.")}</label>` : ""}
 <label><input name="autoCapture" type="checkbox" ${checked(!!p.autoCapture)}> ${zh ? "自动随对话捕获记忆并在闲时自动推进方法进化" : "Automatically capture memories from conversations and advance RSI evolution on idle"}</label>
 <label><input name="sessionInheritance" type="checkbox" ${checked(!!p.sessionInheritance)}> ${zh ? "允许同房间或同项目兼容新会话继承已采用记忆（个人方法由智能体身份管理）" : "Allow compatible new sessions in the same room/project/workspace to inherit adopted memories (personal skills use Agent Identity)"}</label>
 <div class="work-row"><label>${tr("Daily steps")}<input required name="dailySteps" type="number" min="0" max="10000" value="${p.dailySteps}"></label>
 <label>${tr("Idle seconds before work")}<input required name="idleSeconds" type="number" min="1" max="3600" value="${p.idleSeconds}"></label>
 <label>${zh ? "回放每题重复" : "Runs per example"}<select name="replayRepeats"><option value="1" ${p.replayRepeats === 1 ? "selected" : ""}>1×</option><option value="2" ${(p.replayRepeats ?? 2) === 2 ? "selected" : ""}>2×</option></select></label></div>
 <label><input name="paused" type="checkbox" ${checked(p.paused)}> ${tr("Pause background work")}</label>
 <label><input name="evolutionPaused" type="checkbox" ${checked(!!p.evolutionPaused)}> ${zh ? "仅暂停方法进化（保持记忆在线）" : "Pause evolution only (keep memory online)"}</label>
 ${modelSettings(state)}
 <button class="button primary">${tr("Save settings")}</button></form></details>
 ${backgroundJobs(state)}
 ${(probeAudit?.totalProbes || diagnostics.length) ? `<details data-probe-audit><summary>${zh
   ? `探针审计 (${probeAudit?.totalProbes ?? 0}) · 诊断状态 (${diagnostics.length})`
   : `Probe audit (${probeAudit?.totalProbes ?? 0}) · Diagnostics (${diagnostics.length})`}</summary>
   ${probeAudit?.recent?.length ? probeAudit.recent.map((pr) => {
     const calls = pr.accounting.callsCharged ?? pr.accounting.calls ?? 0;
     const inTok = pr.accounting.usage?.input ?? pr.accounting.inputTokens ?? 0;
     const outTok = pr.accounting.usage?.output ?? pr.accounting.outputTokens ?? 0;
     return `<div class="learning-item"><strong>${h(pr.ref)}</strong> · ${h(pr.node)}<small>${calls} calls · ${pr.accounting.durationMs}ms · ${inTok}+${outTok} tok</small></div>`;
   }).join("") : ""}
   ${diagnostics.map((d) => `<div class="learning-item"><strong>${h([d.source, d.stage].filter(Boolean).join("/") || d.scope || "diagnostic")}</strong> · ${h(d.code)}<small>${h(new Date(d.at).toLocaleString())}</small></div>`).join("")}
 </details>` : ""}
 ${
   state.indirect.length
     ? `<details><summary>${tr("Indirect access")} · ${state.indirect.length}</summary>
 <p>${tr("These sessions may have seen material derived from a version. This does not mean they used it. A delivery can be listed before its receipt is confirmed.")}</p>
 ${state.indirect.map((s) => `<div class="learning-item">${h(label(s.actor))} · ${h(s.via)} · ${h(new Date(s.lastAt).toLocaleString(language()))}<small>${tr("Version")} ${h(s.version)} · ${tr("Binding")} ${h(s.epoch)}</small></div>`).join("")}</details>`
     : ""
 }
 <details><summary>${tr("Recent supplies")} · ${state.supplies.length}</summary><p>${tr("Revocation stops future access. Previously exported or delivered copies may remain with the recipient.")}</p>
 ${state.supplies.map((s) => `<div class="learning-item">${h(label(s.actor))}${s.agent ? " · " + h(s.agent.name) + " v" + s.agent.revision : ""} · ${h(s.via)} · ${h(new Date(s.at).toLocaleString(language()))}<small>${tr("Version")} ${h(s.version)}${s.attemptId ? " · " + tr("Attempt") + " " + h(s.attemptId) : ""}</small></div>`).join("")}</details></div>`;
  const pane = body.querySelector<HTMLElement>(".learning-pane")!;
  // A checkpoint can finish between requesting the overview and mounting
  // the pane. Follow only its queued jobs, using the existing snapshot stream.
  pane.querySelector<HTMLButtonElement>("[data-setup-learning]")?.addEventListener("click", () => {
    const advanced = pane.querySelector<HTMLDetailsElement>("[data-advanced]")!;
    advanced.open = true;
    advanced.scrollIntoView({ block: "start" });
    advanced.querySelector<HTMLInputElement>("[name=enabled]")?.focus({ preventScroll: true });
  });
  learningActions(state, pane, run, reload, grants.map(g => ({ id: g.id, label: source(g.id) })), label);
  const pending = new Set(state.jobs.filter(pendingJob).map(j => j.id));
  const contextOpen = () => ui.selection.kind === "context" && !document.getElementById("contextView")?.hidden;
  if (pending.size && contextOpen()) {
    let interacted = false;
    for (const event of ["pointerdown", "focusin", "input", "click"])
      pane.addEventListener(event, () => { interacted = true; }, { once: true });
    const follow = () => {
      const snapshot = ui.snapshot;
      if (!snapshot || !pane.isConnected || snapshot.lastEventSeq <= state.eventSeq) return;
      const missed = (snapshot.events[0]?.seq ?? 0) > state.eventSeq + 1;
      if (!missed && !snapshot.events.some(e => e.seq > state.eventSeq && e.eventType === "ModuleChanged" &&
        e.payload.module === "learning" && pending.has(e.entityId))) return;
      ui.followContext = undefined;
      const notice = pane.querySelector<HTMLElement>("[data-job-update]")!;
      notice.textContent = tr("Local suggestions updated. Refresh when you’re ready.");
      if (!interacted && !body.inert && contextOpen() && (document.getElementById("contextView")?.scrollTop ?? 0) === 0) void run(reload);
    };
    ui.followContext = follow;
    window.setTimeout(() => { if (ui.followContext === follow) follow(); }, 0);
  }
  const memRoot = pane.querySelector<HTMLElement>('[data-versions="memory"]');
  const evoRoot = pane.querySelector<HTMLElement>('[data-versions="evolution"]');
  const emptyRoot = pane.querySelector<HTMLElement>('[data-versions=""]');
  const showMem = memRoot
    ? bindVersions(memRoot, versions, source, label, evaluation.team.launch, (v) => !isEvolvable(v), tr("Versions"))
    : undefined;
  const showEvo = evoRoot
    ? bindVersions(evoRoot, versions, source, label, evaluation.team.launch, (v) => isEvolvable(v), tr("Versions"))
    : undefined;
  const showAll = emptyRoot
    ? bindVersions(emptyRoot, versions, source, label, evaluation.team.launch)
    : undefined;
  const showVersion = (id: string) => {
    const target = versions.get(id);
    if (target && !isEvolvable(target) && showMem) showMem(id);
    else if (target && isEvolvable(target) && showEvo) showEvo(id);
    else showAll?.(id);
  };
  const prepare = pane.querySelector<HTMLDetailsElement>("[data-prepare]");
  if (prepare) {
    const fill = () => {
      if (!prepare.open || prepare.childElementCount > 1) return;
      prepare.insertAdjacentHTML(
        "beforeend",
        grants.length
          ? `
<form data-proposal><fieldset><legend>${tr("Approved originals")}</legend>
 ${grants.map((g) => sourceOption(g, source)).join("")}</fieldset>
 <small>${tr("Each reader needs permission for every original. Only explicitly approved versions can be used.")}</small>
 ${memoryOptions(state)}
 ${action("curate", tr("Suggest excerpts locally"))}
 ${verification ? action("verify", zh ? "预览隔离核验" : "Preview isolated check") : ""}
 <label>${tr("Scope")}<select name="scope">${option("session", tr("Private to the selected reader"))}${rooms.map((r) => option("room:" + r.id, tr("Room") + " · " + r.title)).join("")}
 ${catalog.projects
   .filter((x) => !x.archived)
   .map((x) => option("project:" + x.id, tr("Project") + " · " + x.title))
   .join("")}${option("workspace", tr("Workspace · selected readers only"))}</select></label>
 <label>${tr("Version")}<select name="asset">${option("", tr("New memory"))}${state.versions
   .filter((v) => v.mode === "memory" && v.active)
   .map((v) => option(v.id, tr("Revise") + " · " + v.topic))
   .join("")}</select></label>
 <div class="work-row"><label>${tr("Topic")}<input name="topic" required maxlength="100"></label>
 <label>${tr("Type")}<select name="kind">${["fact", "decision", "pitfall", "lesson", "method", "usercard", "note"].map((k) => option(k, kindLabel(k))).join("")}</select></label></div>
 ${methodRequirements()}
 <label>${tr("Proposed content")}<textarea name="content" required maxlength="1500"></textarea></label>
 <button class="button primary">${tr("Prepare candidate")}</button></form>`
          : `<p>${tr("Select one record in History, turn off “One handoff only” and enable learning for its intended reader.")}</p>`,
      );
    };
    prepare.ontoggle = fill;
    fill();
  }
  const skillForm = pane.querySelector<HTMLFormElement>("form[data-individual]");
  if (skillForm) evaluation.updateFields(skillForm);
  const teamForm = pane.querySelector<HTMLFormElement>("form[data-team]");
  if (teamForm) evaluation.team.update(teamForm, "room");
  function clearPreview(form: HTMLFormElement) {
    const preview = form.querySelector<HTMLElement>("[data-preview]")!;
    preview.replaceChildren();
    delete preview.dataset.stamp;
  }
  pane.oninput = (e) => {
    const field = e.target as HTMLInputElement;
    const form = field.closest<HTMLFormElement>("form[data-launch]");
    if (!form) return;
    if (field.name === "material") materialCount(form);
    clearPreview(form);
  };
  pane.onchange = (e) => {
    const field = e.target as HTMLSelectElement;
    if (teamForm && field.form === teamForm && ["base", "room", "reviewCheck"].includes(field.name))
      evaluation.team.update(teamForm, field.name);
    if (skillForm && field.form === skillForm && field.name === "base") evaluation.updateFields(skillForm);
  };
  pane.onsubmit = (e) => {
    e.preventDefault();
    e.stopPropagation();
    const form = e.target as HTMLFormElement;
    if (form.matches("[data-study],[data-loss]")) {
      form.querySelector<HTMLButtonElement>("button[data-model]")?.click();
      return;
    }
    const data = new FormData(form);
    const get = (name: string) => String(data.get(name) ?? "").trim();
    void run(async () => {
      if (form.dataset.launch) {
        const started = await evaluation.team.start(form, (e.submitter as HTMLButtonElement | null)?.name)
          .catch((error: Error) => {
            if (["input_unavailable", "release_unavailable", "preview_changed", "team_unavailable"].includes(error.message)) {
              clearPreview(form);
              throw Error(language() === "zh-CN"
                ? "原件、权限或团队已变化。请刷新后重新核对分工。"
                : "The originals, access or team changed. Refresh and review the assignments again.");
            }
            throw error;
          });
        if (started) {
          form.closest("dialog")?.close();
          openWork(started.roomId, started.workId);
        }
        return;
      }
      if (form.hasAttribute("data-individual") || form.hasAttribute("data-team") || form.dataset.evaluate) {
        try {
          await evaluation.submit(form);
        } catch (error) {
          if (error instanceof Error && reasons[error.message]) {
            const wrapped = Error(reasons[error.message]);
            (wrapped as Error & { rawCode?: string }).rawCode = error.message;
            throw wrapped;
          }
          throw error;
        }
        toast(form.dataset.evaluate ? tr("Evaluation queued for the next idle window") : tr("Candidate created"));
      } else if (form.dataset.share) {
        const v = state.versions.find((v) => v.id === form.dataset.share)!;
        await api.tool("memory_share", {
          version: v.id,
          hash: v.hash,
          roomId: get("room"),
          grants: data.getAll("grants"),
        });
      } else if (form.hasAttribute("data-scope-capture")) {
        const activeSet = new Set(data.getAll("activeScope").map(String));
        const nextDisabled = captureScopes.filter((sc) => !activeSet.has(sc.key)).map((sc) => sc.key);
        await api.tool("learning_configure", {
          expectedRevision: p.revision,
          enabled: p.enabled,
          dailySteps: p.dailySteps,
          idleSeconds: p.idleSeconds,
          paused: p.paused,
          captureDisabledScopes: nextDisabled,
        });
        toast(zh ? "已保存逐范围自动捕获设置" : "Per-scope capture settings saved");
      } else if (form.hasAttribute("data-settings")) {
        await api.tool("learning_configure", {
          ...selectedModels(state, data),
          expectedRevision: p.revision,
          enabled: data.getAll("enabled"),
          ...(form.elements.namedItem("memoryOnRequest") ? { memoryOnRequest: data.has("memoryOnRequest") } : {}),
          autoCapture: data.has("autoCapture"),
          sessionInheritance: data.has("sessionInheritance"),
          replayRepeats: Number(get("replayRepeats")) === 1 ? 1 : 2,
          dailySteps: Number(get("dailySteps")),
          idleSeconds: Number(get("idleSeconds")),
          paused: data.has("paused"),
          evolutionPaused: data.has("evolutionPaused"),
        });
      } else if (form.hasAttribute("data-proposal")) {
        const selected = data.getAll("grants").map(String);
        const reader = grants.find((g) => g.id === selected[0]);
        if (!reader) throw Error(tr("Choose an authorized original."));
        const [kind, id] = get("scope").split(":");
        const base = state.versions.find((v) => v.id === get("asset"));
        await api.tool("memory_propose", {
          grants: selected,
          kind: get("kind"),
          ...requirements(data),
          topic: get("topic"),
          content: get("content"),
          assetId: base?.assetId,
          expectedRevision: base?.revision,
          scope: { kind, id: kind === "session" ? reader.recipient : id },
        });
      }
      await reload();
    });
  };
  pane.onclick = (e) => {
    const blindBtn = (e.target as Element).closest<HTMLButtonElement>("[data-blind-action]");
    if (blindBtn) {
      e.preventDefault();
      e.stopPropagation();
      const form = blindBtn.closest<HTMLFormElement>("form[data-launch]");
      const wizard = blindBtn.closest<HTMLElement>("[data-blind-wizard]");
      const out = wizard?.querySelector<HTMLElement>("[data-blind-output]");
      const op = blindBtn.dataset.blindAction;
      void run(async () => {
        if (op === "preview") {
          const grantId = wizard?.querySelector<HTMLSelectElement>("[data-blind-grant]")?.value;
          if (!grantId) throw Error(zh ? "请先选择一份已授权原件。" : "Choose an authorized original first.");
          const idempotencyKey = crypto.randomUUID();
          const prev = await api.tool<{
            preview: string;
            route: { provider: string; model: string; effort: string };
            reviewer: string;
            objective: string;
          }>("blind_preview", { grantId, idempotencyKey });
          const dest = `${prev.route.provider} · ${prev.route.model} · ${prev.route.effort}`;
          if (
            !(await confirmAction({
              title: zh ? "确认封存盲审独立首稿" : "Confirm sealed blind draft",
              message: zh
                ? `将在不暴露任何候选答案的情况下，为复核人「${label(prev.reviewer)}」通过 ${dest} 生成独立首稿：\n\n${prev.objective.slice(0, 240)}`
                : `Seal an isolated first answer for reviewer “${label(prev.reviewer)}” via ${dest} before seeing any candidate replies?\n\n${prev.objective.slice(0, 240)}`,
              trigger: blindBtn,
            }))
          )
            return;
          const job = await api.tool<{ id: string; state?: string }>("blind_seal", {
            grantId,
            idempotencyKey,
            preview: prev.preview,
          });
          const inputEl = form?.querySelector<HTMLInputElement>('input[name="blindDraftId"]');
          if (inputEl) inputEl.value = job.id;
          if (form) clearPreview(form);
          if (out) {
            out.innerHTML = `<p role="status">${h(
              zh
                ? `已提交盲审首稿任务（${job.id}），已自动填入上方编号；任务完成后即可预览分工并启动。`
                : `Blind draft job queued (${job.id}) and filled in above. Once finished, preview assignments to start.`,
            )}</p>`;
          }
          toast(zh ? "盲审首稿任务已封存提交" : "Blind draft seal queued");
          return;
        }
        if (op === "inspect") {
          const jobId = form?.querySelector<HTMLInputElement>('input[name="blindDraftId"]')?.value.trim();
          if (!jobId) throw Error(zh ? "请先填写或封存一个盲审首稿任务编号。" : "Enter or seal a blind draft job ID first.");
          const ev = await api.tool<{
            digest: string;
            at: string;
            text: string;
            receipt?: { outputHash?: string };
          }>("blind_evidence", { jobId });
          if (out) {
            out.innerHTML = `<section class="learning-item" data-blind-evidence>
              <strong>${zh ? "已封存盲审首稿" : "Sealed blind draft"} · ${h(new Date(ev.at).toLocaleString(language()))}</strong>
              <small>SHA-256 · ${h(ev.digest)}</small>
              <div class="context-copy" data-blind-text></div>
            </section>`;
            appendOriginal(out.querySelector("[data-blind-text]")!, ev.text);
          }
        }
      });
      return;
    }
    const deferBtn = (e.target as Element).closest<HTMLButtonElement>("[data-defer-suggestions]");
    if (deferBtn) {
      e.preventDefault();
      e.stopPropagation();
      suggestionsDeferred = !suggestionsDeferred;
      const box = pane.querySelector<HTMLDetailsElement>("[data-pending-suggestions]");
      if (box) {
        box.dataset.deferred = suggestionsDeferred ? "true" : "false";
        const inner = box.querySelector<HTMLElement>("[data-pending-suggestions-body]");
        if (inner) inner.innerHTML = renderPendingSuggestionsBody();
      }
      return;
    }
    const t = (e.target as Element).closest<HTMLButtonElement>("[data-learning]");
    if (!t) return;
    e.preventDefault();
    e.stopPropagation();
    const op = t.dataset.learning!,
      value = t.value;
    // Local navigation must happen outside the request guard. An inert
    // dialog body cannot move keyboard focus to the comparison target.
    if (op === "work" && t.dataset.room) {
      t.closest("dialog")?.close();
      openWork(t.dataset.room, value);
      return;
    }
    if (op === "linked") {
      showVersion(value);
      return;
    }
    void run(async () => {
      if (op === "report") {
        const v = versions.get(value)!;
        const panel = t.closest("article")!.querySelector<HTMLElement>(".evaluation-panel")!;
        return evaluation.report(v, panel);
      }
      if (op === "share") {
        const v = versions.get(value)!;
        const form = document.createElement("form");
        form.dataset.share = v.id;
        form.innerHTML = `<p>${tr("Prepare a separate room version. Select each reader’s grant for the same original. No new permissions will be granted.")}</p>
         <label>${tr("Room")}<select name="room" required>${rooms.map((r) => option(r.id, r.title)).join("")}</select></label>
         <fieldset><legend>${tr("Readers and sources")}</legend>${grants
           .filter((g) => !g.projectId)
           .map((g) => sourceOption(g, source, v.grants.includes(g.id)))
           .join("")}</fieldset>
         <button class="button primary">${tr("Review room candidate")}</button>`;
        t.closest(".work-row")!.replaceWith(form);
        return;
      }
      if (op === "source") {
        const offset = Number(t.dataset.offset ?? 0);
        const box = t.closest<HTMLElement>(".learning-original") ?? document.createElement("span");
        const card = t.closest<HTMLElement>("article[data-version]");
        let reply: { text: string; nextOffset: number | null; fullSourceServed?: boolean };
        try {
          reply = await api.tool("learning_source", { grantId: value, offset });
        } catch (error) {
          if (error instanceof Error && error.message === "learning_source_unavailable") {
            if (!card && !box.isConnected) t.replaceWith(box);
            (card ?? box).textContent = tr("This original is no longer available. Refresh to review the current permissions.");
            return;
          }
          throw error;
        }
        if (!t.isConnected) return;
        if (!box.isConnected) {
          box.className = "learning-original";
          t.replaceWith(box);
          const copy = document.createElement("span");
          copy.className = "context-copy";
          copy.tabIndex = 0;
          const status = document.createElement("small");
          status.setAttribute("role", "status");
          box.append(copy, status, t);
        }
        const copy = box.querySelector<HTMLElement>(".context-copy")!;
        const before = copy.scrollHeight;
        appendOriginal(copy, reply.text);
        if (offset) copy.scrollTop = Math.max(0, before - 36);
        box.querySelector("small")!.textContent =
          reply.nextOffset === null ? tr("Full original loaded") : tr("More text available");
        if (reply.nextOffset === null) {
          t.remove();
          const slot = card?.querySelector<HTMLElement>("[data-after-review]");
          if (slot && reply.fullSourceServed) {
            card!.querySelector("[data-read-prompt]")?.remove();
            slot.outerHTML = action("adopt", tr("Adopt"), card!.dataset.version!, true);
          }
        }
        else {
          t.dataset.offset = String(reply.nextOffset);
          t.textContent = tr("Read more");
        }
        return;
      }
      if (op === "verified") {
        const result = await api.tool<{ quote: string; start: number; end: number }>("learning_verification", { jobId: value });
        const quote = document.createElement("blockquote");
        quote.textContent = `[${result.start}, ${result.end}) · ${result.quote}`;
        t.replaceWith(quote);
        return;
      }
      if (op === "verify") {
        const ids = new FormData(t.form!).getAll("grants");
        if (ids.length !== 1) throw Error(zh ? "请选择一份原件。" : "Choose exactly one original.");
        const request = { grantId: ids[0], idempotencyKey: crypto.randomUUID() };
        const result = await api.tool<{ route: NonNullable<typeof verification>; bytes: number; preview: string }>(
          "learning_verify_preview", request);
        const destination = `${result.route.provider} · ${result.route.model} · ${result.route.effort}`;
        if (!(await confirmAction({
          title: zh ? "确认发送原件核验" : "Confirm original verification",
          message: zh ? `将原件的 ${result.bytes} 字节发送给 ${destination} 核验？` :
            `Send ${result.bytes} bytes from this original to ${destination} for verification?`,
          trigger: t,
        }))) return;
        await api.tool("learning_verify", { ...request, preview: result.preview });
      } else if (op === "curate") {
        const ids = new FormData(t.form!).getAll("grants");
        if (!ids.length) throw Error(tr("Select at least one source first."));
        await api.tool("memory_curate", { grants: ids });
        toast(tr("Queued for the next idle window"));
      } else if (op === "trigger-memory") {
        await api.tool("learning_trigger", { action: "memory" });
        toast(zh ? "已触发立即沉淀记忆" : "Triggered immediate memory flush");
      } else if (op === "trigger-evolve") {
        if (p.paused || p.evolutionPaused) {
          toast(zh ? "方法进化已暂停，请先恢复" : "Evolution is paused; resume first");
          return;
        }
        await api.tool("learning_trigger", { action: "evolve" });
        toast(zh ? "已触发立即执行进化步骤" : "Triggered immediate evolution pass");
      } else if (op === "retry-watermark") {
        await api.tool("memory_retry_watermark", { watermarkId: value, action: "retry" });
        toast(zh ? "已重新加入记忆沉淀队列" : "Re-queued memory capture batch");
      } else if (op === "dismiss-watermark") {
        await api.tool("memory_retry_watermark", { watermarkId: value, action: "dismiss" });
        toast(zh ? "已忽略该中断批次" : "Dismissed interrupted batch");
      } else if (op === "authorize-models") {
        await api.tool("learning_configure", {
          expectedRevision: p.revision,
          enabled: p.enabled,
          dailySteps: p.dailySteps,
          idleSeconds: p.idleSeconds,
          paused: p.paused,
          authorizeOutboundModels: true,
        });
        toast(zh ? "已授权启用推荐后台模型路由" : "Authorized recommended outbound model bindings");
      } else if (op === "toggle-evolution") {
        // Resuming evolution from global pause or evolution-only pause clears both; pausing pauses only evolution.
        const resuming = Boolean(p.paused || p.evolutionPaused);
        await api.tool("learning_configure", {
          expectedRevision: p.revision,
          enabled: p.enabled,
          dailySteps: p.dailySteps,
          idleSeconds: p.idleSeconds,
          paused: false,
          evolutionPaused: !resuming,
        });
      } else if (op === "stop") await api.tool("learning_stop", { jobId: value });
      else if (op !== "refresh") {
        const v = versions.get(value)!;
        const rawReason = t.closest("article")!.querySelector<HTMLInputElement>("[name=reason]")!.value.trim();
        const isOneClickForget = op === "withdraw" && !isEvolvable(v) && v.status === "current" && v.admission === "auto";
        const isOneClickUndo = op === "undo" && isEvolvable(v);
        const reason =
          rawReason ||
          (isOneClickForget
            ? zh ? "一键遗忘自动捕获记忆" : "Owner forgot auto-captured memory"
            : isOneClickUndo
              ? zh ? "一键收回本次版本" : "Owner undid version adoption"
              : "");
        if (!reason) {
          t.closest("article")!.querySelector<HTMLInputElement>("[name=reason]")!.focus();
          throw Error(tr("Add a decision note to this version."));
        }
        const together=await groupDecision(t.closest("article")!,v,versions,op,t);
        if(together===null)return;
        await api.tool("asset_decide", {
          together,
          assetId: v.assetId,
          version: v.id,
          expectedRevision: v.revision,
          hash: v.hash,
          action: op,
          companion: v.companion,
          reason,
        });
      }
      await reload();
    });
  };
}
