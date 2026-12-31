import { assetText } from "./evaluation.js";
import { shared, newRequest, requestsPanel, estimate, type Pending, type Coverage } from "./shared-study.js";
import { session, ui } from "./state.js";
import { isEvolvable, type Learning, type Route, type SampleEvidence, type Version } from "./learning-model.js";
import { api } from "./api.js";
import { confirmAction, promptInput } from "./confirm-dialog.js";
import { bi, language } from "./locale.js";
import { escapeHtml as h } from "./format.js";

export function sampleSufficiencyHtml(
  ev: SampleEvidence | undefined,
  zh: boolean,
  opts?: { compact?: boolean },
): string {
  if (!ev?.insufficientEvidence) return "";
  if (opts?.compact) {
    return `<small class="learning-sufficiency-inline" data-sample-sufficiency="insufficient-ref" data-candidate-total="${ev.candidateTotal}" data-excluded-no-acceptance="${ev.excludedNoAcceptance}" data-effective-protection="${ev.effectiveProtection}" data-effective-real-aa="${ev.effectiveRealAA}" data-enrolled-protection="${ev.enrolledProtection}" data-recorded-real-aa="${ev.recordedRealAA}" data-real-aa-bar-active="${ev.realAaBarActive}" role="status">${zh
      ? "仍需积累更多独立正式验收样本后再进行验证（详见上方样本说明）。"
      : "More independent, formally accepted work is needed before verification (see summary above)."}</small>`;
  }
  return `<section class="learning-sufficiency" data-sample-sufficiency="insufficient" data-candidate-total="${ev.candidateTotal}" data-excluded-no-acceptance="${ev.excludedNoAcceptance}" data-effective-protection="${ev.effectiveProtection}" data-effective-real-aa="${ev.effectiveRealAA}" data-enrolled-protection="${ev.enrolledProtection}" data-recorded-real-aa="${ev.recordedRealAA}" data-real-aa-bar-active="${ev.realAaBarActive}" role="status">
    <strong>${zh ? "样本不足，尚未验证" : "Insufficient samples, not yet verified"}</strong>
    <small>${zh
      ? "不影响日常使用。只有正式验收的独立工作才可能计入验证，自动交付不计入。"
      : "You can keep working. Only independent, formally accepted work is eligible. Automatic deliveries do not count."}</small>
    <details class="learning-detail"><summary>${zh ? "样本统计" : "Sample counts"}</summary>
    <small data-sample-counts>${zh
      ? `已登记保护 ${ev.enrolledProtection} · 已完成真实 A/A ${ev.recordedRealAA}/${ev.minRealAA} · 独立根候选 ${ev.candidateTotal}（未正式确认排除 ${ev.excludedNoAcceptance} · 保护池合格根 ${ev.effectiveProtection} · 校准池合格根 ${ev.effectiveRealAA}）`
      : `Enrolled protection ${ev.enrolledProtection} · Observed real A/A ${ev.recordedRealAA}/${ev.minRealAA} · Independent-root candidates ${ev.candidateTotal} (excluded unaccepted ${ev.excludedNoAcceptance} · eligible protection ${ev.effectiveProtection} · eligible real A/A ${ev.effectiveRealAA})`}</small>
    </details>
  </section>`;
}

/** Humanizes structured gain-gate reason codes & legacy backend diagnostic strings into natural EN/ZH (`QA-R2-REAL-007`). */
export function formatGainReason(raw: string, zh: boolean): string {
  const s = raw.trim();
  if (!s) return "";
  if (s === "judge_not_calibrated" || /^Judge not qualified by authoritative Calibration\.report\(\)\.qualified/i.test(s)) {
    return zh
      ? "评审模型尚未校准，暂时无法判断改进效果"
      : "Judge model is not calibrated yet, so improvement cannot be verified";
  }
  if (/^Judge noise not calibrated; verdict relies strictly on deterministic checkers\.?$/i.test(s)) {
    return zh
      ? "评审噪声尚未校准，当前仅依据确定性检查给出结论"
      : "Judge noise is not calibrated yet; verdict relies on deterministic checks only";
  }
  if (/^No improvement cases measured\.?$/i.test(s)) {
    return zh ? "尚无已测量的改善样例" : "No improvement cases measured yet";
  }
  const minCases = /^(\d+) improvement case\(s\) measured; at least (\d+) required to claim gain\.?$/i.exec(s);
  if (minCases) {
    return zh
      ? `已测量 ${minCases[1]} 条改善样例，至少需要 ${minCases[2]} 条才能确认增益`
      : `${minCases[1]} improvement case(s) measured; at least ${minCases[2]} required to confirm gain`;
  }
  if (/^Improvement cases did not reach minimum useful difference with significance\.?$/i.test(s)) {
    return zh
      ? "改善样例尚未达到统计显著的有效提升幅度"
      : "Improvement cases did not reach a statistically significant gain";
  }
  const unmeasured = /^([^:]+):\s*(\d+)\/(\d+) measured \(< (\d+)%\)$/i.exec(s);
  if (unmeasured) {
    return zh
      ? `${unmeasured[1]} 组覆盖率不足（已测 ${unmeasured[2]}/${unmeasured[3]}，低于 ${unmeasured[4]}% 门槛）`
      : `${unmeasured[1]} coverage below threshold (${unmeasured[2]}/${unmeasured[3]} measured, < ${unmeasured[4]}%)`;
  }
  const broken = /^([^:]+):\s*(\d+) consistently broken case\(s\)/i.exec(s);
  if (broken) {
    return zh
      ? `${broken[1]} 组存在 ${broken[2]} 条持续回归样例`
      : `${broken[1]} has ${broken[2]} consistently failing case(s)`;
  }
  const hardFall = /^([^:]+):\s*hard checks regressed/i.exec(s);
  if (hardFall) {
    return zh ? `${hardFall[1]} 组硬性检查出现回退` : `${hardFall[1]} hard checks regressed`;
  }
  const softFall = /^([^:]+):\s*judge reading regressed/i.exec(s);
  if (softFall) {
    return zh ? `${softFall[1]} 组评审打分显著回退` : `${softFall[1]} judge score regressed beyond noise`;
  }
  const forbidden = /^([^:]+):\s*forbidden (\S+) rose/i.exec(s);
  if (forbidden) {
    return zh
      ? `${forbidden[1]} 组禁令违规（${forbidden[2]}）比例上升`
      : `${forbidden[1]} forbidden ${forbidden[2]} rate increased`;
  }
  const impFall = /^Improvement family regressed over (\d+) cases/i.exec(s);
  if (impFall) {
    return zh
      ? `改善样例族在 ${impFall[1]} 条用例上出现回退`
      : `Improvement family regressed over ${impFall[1]} cases`;
  }
  const gained = /^(?:Defects fixed more often|Read better) over (\d+) cases/i.exec(s);
  if (gained) {
    return zh
      ? `在 ${gained[1]} 条改善样例上验证到显著正向收益`
      : `Verified significant improvement across ${gained[1]} cases`;
  }
  const slower = /^Candidate took (\d+%) more time over (\d+) cases/i.exec(s);
  if (slower) {
    return zh
      ? `候选方案在 ${slower[2]} 条样例上耗时增加 ${slower[1]}，超出噪声容忍范围`
      : `Candidate took ${slower[1]} longer across ${slower[2]} cases, beyond the noise band`;
  }
  const faster = /^Efficiency gain:\s*(\d+%) less time over (\d+) cases/i.exec(s);
  if (faster) {
    return zh
      ? `效率提升：在 ${faster[2]} 条样例上耗时减少 ${faster[1]}`
      : `Efficiency gain: ${faster[1]} less time across ${faster[2]} cases`;
  }
  return term(s);
}

const t = bi;

function formatRuleChangeSummary(value: object | undefined): string {
  if (!value) return t("None", "无");
  const rec = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const [k, v] of Object.entries(rec)) {
    if (v === undefined || v === null || v === "") continue;
    const text = typeof v === "string" ? v : Array.isArray(v) ? v.map(String).join(", ") : String(v);
    parts.push(`${k}: ${text.slice(0, 180)}`);
  }
  return parts.length ? parts.join(" · ") : t("Empty rule", "空条目");
}
const pin = (v: Version) => ({ assetId: v.assetId, version: v.id, hash: v.hash, expectedRevision: v.revision });
const button = (name: string, value: string, label: string) =>
  `<button type="button" class="button secondary" data-model="${name}" value="${h(value)}">${h(label)}</button>`;
const terms: Record<string, [string, string]> = {
  workspace: ["Workspace", "工作区"], single_host: ["One host", "单一宿主"], cross_family: ["Across model families", "跨模型系列"],
  inconclusive: ["Inconclusive", "尚无定论"], insufficient: ["Insufficient evidence", "证据不足"],
  pass: ["Passed", "通过"], fail: ["Failed", "未通过"], all: ["All cohorts", "全部范围"],
  judge_involved: ["Includes model review", "含模型评审"], deterministic: ["Deterministic checks", "确定性检查"],
  single_cohort: ["One cohort", "单批次"], by_version: ["By version", "按版本"],
  merge: ["Merge", "合并"], rescope: ["Change scope", "调整范围"], promote: ["Promote", "提级"],
  retire: ["Retire", "退役"], split: ["Split", "拆分"], withdraw: ["Withdraw", "撤回"],
  already_finished: ["already finished", "已完成"],
  in_flight: ["in flight", "执行中"],
  retry_limit_exhausted: ["retry limit reached", "已达重试上限"],
  dependencies_not_ready: ["dependencies not ready", "依赖未就绪"],
  terminal: ["terminal", "终态"],
  model_not_authorized: ["model not authorized", "模型未授权"],
  revoked: ["revoked", "已撤权"],
  budget_exhausted: ["daily budget reached", "今日额度已满"],
};
function term(code: string) {
  const pair = terms[code];
  return pair ? t(...pair) : code.replaceAll("_", " ");
}
function retryBlockedLabel(reason?: string) {
  return term(reason ?? "terminal");
}
type Job = Learning["jobs"][number];
type Preview = { projected?:Coverage; notBefore?:number; route: Route; preview: string; prompt?: string };
type Advice = {
  action: string; versions: string[]; reason: string; quote: string;
  targetScope?: { kind: string; id?: string };
  span: { start: number; end: number; version?: string };
};
type AppliedMaintenance = {
  action: string;
  targets: string[];
  successor?: string;
  candidate?: string;
  reason?: string;
  takenBackAt?: string;
};
type Finding = {
  mode: string;
  autoAdopted?: string[];
  appliedMaintenance?: AppliedMaintenance[];
  skippedRevival?: { topic: string; matchedVersionId: string }[];
  findings: { entries?: (Advice & { topic: string; kind: string })[]; suggestions?: Advice[] };
};
type Citation = { phase: string; start: number; end: number; version: string };
type Study = {
  set?: string;
  requests?: Pending[];
  proposal?: { why: string; predicts: string; boundary: string; change: string };
  assessment?: { declared?:string[]; team?: { members: string[] }; spans: Citation[]; decision: { cause: string; finding: string; hard: number; proc: number; eff: number; align: number } };
  open?: boolean;
  reassessFor?: string;
  review?: { result: { decision: string; reason: string } };
  spans?: Citation[];
  recurrences?: { workId: string; finding: string }[];
  reflection?: {
    verdict: string;
    summary: string;
    uses: number;
    ageDays: number;
    carriers: { version: string; kind: string; topic: string }[];
    recommendTakeBack: boolean;
  };
  version?: Version;
  finding?: { why: string };
  memory?: { refs: string[] };
};
const destination = (route: Route) => [route.provider, route.model, route.effort].join(" · ");
const NON_RECORD_PROTOCOLS = new Set([
  "feedback/v1",
  "tidy_ledger/v1",
  "rerun/v1",
  "calibration/v1",
  "calibration/v2",
  "calibration_real/v1",
]);
export function jobTools(job: Job) {
  if (job.state !== "finished" || !job.model) return "";
  const head = job.refs[0] ?? "";
  if (job.purpose === "replay_execution" && head === "try/v1")
    return button("trial-result", job.id, t("Read trial result","查看试用结果"));
  if (job.purpose === "memory_maintenance" || job.purpose === "memory_backfill")
    return button("findings", job.id, t("Inspect findings","查看评审结果"));
  if (
    (job.purpose === "learning_evaluator" || job.purpose === "learning_study" || job.purpose === "adoption_reflection") &&
    !NON_RECORD_PROTOCOLS.has(head)
  )
    return button("record", job.model.key, job.purpose === "adoption_reflection" ? t("Read reflection","查看采用后反思") : t("Read findings","查看诊断"));
  return "";
}

export function memoryOptions(state: Learning) {
  const p = state.policy;
  return `<div class="work-row">
    ${p.models?.bindings.memory_backfill && p.backfill && p.backfill !== "off"
      ? button("capture", "", t("Preview capture","预览模型补漏")) : ""}
    </div>`;
}

export function researchOptions(state: Learning, choices: string) {
  const p = state.policy;
  const individual = p.enabled.includes("individual");
  const team = p.enabled.includes("team");
  if (!individual && !team) return "";
  const authors = [...new Set((ui.model?.rooms ?? []).flatMap(r=>r.members))]
    .filter(m=>session(m)?.enabled && session(m)?.writable);
  const methods = state.versions.filter(v=>v.active && v.kind==="method");
  return `<details data-intelligence data-curator>
    <summary>${t("Study a completed assignment", "研究已交付工作")}</summary>
    <details><summary>${t("Reserve a private test set","冻结私有回放题组")}</summary>
      <p>${t("Import a JSON file with cases. Use a separate approved permit per case. Keep tasks and expected answers out of room history.",
        "导入含 cases 的 JSON 文件，每个用例绑定独立的已授权许可。请勿在房间中发布题目或标准答案。")}</p>
      <label>${t("Private case file","私有题组文件")}<input type="file" accept=".json" data-replay-file></label>
      ${button("reserve", "", t("Reserve test set","冻结题组"))}<output data-reserved></output>
    </details>
    ${p.models?.bindings.learning_evaluator ? `<form data-loss>
      <label>${t("Work ID","工作编号")}<input name="workId" required></label>
      <label>${t("Submitted attempt ID","已交付的尝试编号")}<input name="attemptId" required></label>
      <label>${t("Trigger","触发原因")}<select name="trigger">
        <option value="feedback">${t("Owner feedback","用户反馈")}</option>
        <option value="failure">${t("Failure","失败")}</option>
        <option value="sample">${t("Audit sample","例行抽检")}</option>
      </select></label>
      ${team ? `<fieldset data-team-study><legend>${t("Team research","团队研究")}</legend>
        ${individual ? `<label><input type="checkbox" name="team">${t("Study coordination on this assignment","研究本次工作中的协作问题")}</label>`
          : '<input type="hidden" name="team" value="yes">'}
        <p>${t("Select 2–4 authors. The assessed assignee is the independent reviewer. Permissions are rechecked before sending.",
          "选择 2 至 4 位执行成员。被评损的交付者担任独立复核人，发送前重新核验权限。")}</p>
        ${authors.map(m=>`<label><input type="checkbox" name="member" value="${h(m)}">${h(session(m)?.alias ?? m)}</label>`).join("")}
        ${methods.length ? `<p>${t("Planning methods","可选协作方法")}</p>` : ""}
        ${methods.map(v=>`<label><input type="checkbox" name="method" value="${h(v.id)}">${h(v.topic ?? "")}</label>`).join("")}
      </fieldset>` : ""}
      <fieldset><legend>${t("Approved evidence","获准用于评损的证据")}</legend>${choices}</fieldset>
      <label><input type="checkbox" name="immediate">${t("Run immediately (skip idle wait)","立即执行（跳过空闲等待）")}</label>
      ${button("loss", "", t("Preview assessment","预览评损"))}
    </form>` : t("Assign an assessment model in settings.","在设置中指定评损模型后可发起研究。")}
  </details>`;
}

export function methodRequirements() {
  return `<details data-method-requires><summary>${t("Planning method prerequisites","协作方法前提")}</summary>
    ${["coordinator","worker","reviewer"].map((role, i) =>
      `<label><input type="checkbox" name="roles" value="${role}" ${i ? "" : "checked"}>${language() === "zh-CN" ? ["统筹","执行","复核"][i] : role}</label>`).join("")}
    <label>${t("Required tool names, comma separated","必需的工具名，用逗号分隔")}<input name="tools"></label>
    <label>${t("Evidence version IDs, comma separated","所需证据版本号，用逗号分隔")}<input name="evidence"></label></details>`;
}
export function requirements(data: FormData) {
  if (data.get("kind") !== "method") return {};
  const list = (key: string) => String(data.get(key) ?? "").split(/[,，]/u).map(s => s.trim()).filter(Boolean);
  return { requires: { roles: data.getAll("roles"), tools: list("tools"), evidence: list("evidence") } };
}
export function practiceTools(v: Version) {
  if (!v.supported || !v.content) return "";
  if (!isEvolvable(v)) return `<small>${t("Historical sources","历史来源")} ${v.sources?.length ?? 0} ·
    ${t("Current support","当前支持")} ${v.support?.length ?? 0}${v.claimSupport ? ` · ${t("Claims","条款")} ${v.claimSupport.live}/${v.claimSupport.total}` : ""}${v.splitFrom ? ` · ${t("Split from revoked composite","由部分撤权拆包生成")}` : ""}${v.promotedFrom ? ` · ${t("Promoted to workspace","已提级至工作空间")}` : ""}</small>
    <div class="work-row">${v.active ? button("correct", v.id, t("Correct excerpt","纠正摘录")) : ""}
    ${v.active && v.scope.kind === "project" && v.kind !== "method" && !v.partialQuote ? button("promote", v.id, t("Promote to workspace","提级至工作空间")) : ""}</div>`;

  const refl = v.reflection;
  const verdictNames: Record<string, [string, string]> = {
    effective: ["Effective", "有效"],
    harmful: ["Harmful", "有害"],
    mixed: ["Mixed", "混合"],
    shared: ["Shared credit", "共享载体"],
    inconclusive: ["Inconclusive", "暂难定论"],
  };
  const verdictLabel = (code: string) => verdictNames[code] ? t(...verdictNames[code]) : code;
  const reflectionBanner = refl?.latest
    ? `<div role="status" class="${refl.didNotHold.flagged ? "decision-warning" : "learning-item"}">
      <strong>${t("Post-adoption reflection","采用后反思")} · ${h(verdictLabel(refl.latest.verdict))}</strong> · ${h(refl.latest.summary)}
      ${refl.latest.carriers.length ? `<small>${t("Overlapping carriers","重叠载体")} · ${h(refl.latest.carriers.map(c => c.topic).join(", "))}</small>` : ""}
      ${button("record", refl.latest.key, t("Read reflection","查看采用后反思"))}</div>`
    : "";
  const didNotHoldOnly = refl?.didNotHold.flagged && !(v.observations?.length) && !refl.latest
    ? `<div role="status" class="decision-warning"><strong>${t("Did not hold","改进未保持")}</strong> · ${t("Review changes and consider taking back.","请复核改动并考虑收回。")}</div>`
    : "";
  return `<div class="work-row">
    ${shared(v) ? button("shared-queue",v.id,t("Review shared requests","合并审阅共享请求")) : ""}
    ${v.study ? button("record", v.study, t("Reasons and evidence","查看原因与证据")) : ""}
    ${v.mode==="individual" && v.status === "candidate" ? button("try", v.id, t("Try once","仅试用一次")) : ""}
    ${v.active && refl && (refl.due || refl.uses > 0 || refl.recurrences > 0 || refl.ageDays >= 14)
      ? button("reflect", v.id, refl.due ? t("Reflection due · run now","采用后反思到期 · 立即预览") : t("Preview reflection","预览采用后反思"))
      : ""}
    ${reflectionBanner}
    ${didNotHoldOnly}
    ${(v.observations ?? []).map(o => `<div role="status" class="decision-warning">
      <strong>${t("Did not hold","改进未保持")}</strong> · ${h(o.finding)}
      ${button("record",o.key,t("Check evidence","复核证据"))}</div>`).join("")}
    ${(v.recurrenceAudit?.pendingReviewQueue ?? []).map(pr => `<div role="status" class="decision-warning" data-pending-recurrence="${h(pr.key)}">
      <strong>${t("Possible recurrence (needs confirmation)","疑似复发（待人工确认）")}</strong> · ${h(pr.finding)}
      <div class="work-row">${button("resolve-recurrence", `${pr.key}/${v.id}/confirmed`, t("Confirm recurrence","确认复发"))}${button("resolve-recurrence", `${pr.key}/${v.id}/dismissed`, t("Dismiss","忽略"))}${button("record", pr.key, t("Check evidence","复核证据"))}</div></div>`).join("")}
    ${v.mode === "individual" && v.active && v.scope.kind === "room" && v.readers.length === 1
      ? button("outputs", v.id, t("Work handoffs", "工作交接")) : ""}
    ${v.mode==="individual" && v.active && !v.companion && !v.atomic ? button("history", v.id, t("Changes and take back","修改记录与逐条收回")) : ""}</div>`;
}

export function learningActions(state: Learning, pane: HTMLElement, run: (fn: () => Promise<unknown>) => Promise<void>,
  reload: () => Promise<void>, approved: {id: string; label: string}[],label:(id:string)=>string) {
  const version = (id: string) => {
    const v = state.versions.find(v => v.id === id);
    if (!v) throw Error(t("Refresh to inspect the current version.","请刷新以查看当前版本。"));
    return v;
  };
  async function authorize(kind: "memory_curate" | "curator" | "replay" | "practice_try", task: object, immediate = false, trigger?: HTMLElement | null) {
    const response = await api.tool<Preview>(kind + "_preview", task);
    const target = destination(response.route);
    const previewBody = response.prompt ?? t("Structured review request prepared for this task.", "已为本次任务准备好结构化评审请求。");
    if (!(await confirmAction({
      title: t("Confirm model send", "确认发送至模型"),
      message: estimate(response.projected, response.notBefore) + t("Send these materials to ", "将这些材料发送至 ") + target + "?\n" + previewBody,
      trigger,
    }))) return;
    if (kind === "memory_curate") await api.tool(kind, { model: { ...task, preview: response.preview }, ...(immediate ? { immediate: true } : {}) });
    else await api.tool(kind + "_run", { ...task, preview: response.preview, ...(immediate ? { immediate: true } : {}) });
    await reload();
  }
  async function findings(id: string, panel: HTMLElement) {
    const review = await api.tool<Finding>("memory_findings", { jobId: id });
    const body = review.findings;
    const items = body.entries ?? body.suggestions ?? [];
    const applied = review.appliedMaintenance ?? [];
    const autoAdopted = review.autoAdopted ?? [];
    const skippedRevival = review.skippedRevival ?? [];
    const appliedKey = (actionName: string, versionsList: readonly string[] = []) => `${actionName}:${[...versionsList].sort().join(",")}`;
    const appliedSet = new Set(applied.map((a) => appliedKey(a.action, a.targets ?? [])));
    const topicOrId = (verId: string) => state.versions.find((v) => v.id === verId)?.topic ?? verId.slice(0, 8);
    const hasAutoActivity = applied.length > 0 || autoAdopted.length > 0;
    const pendingSuggestions = (body.suggestions ?? []).filter((s) => !appliedSet.has(appliedKey(s.action, s.versions)));
    const header =
      review.mode === "shadow"
        ? t("Shadow · no changes", "影子评审 · 无改动")
        : hasAutoActivity && !pendingSuggestions.length
          ? t("Auto-applied audit", "自动落地审计")
          : hasAutoActivity
            ? t("Auto-applied + awaiting confirmation", "部分自动落地 · 余项待确认")
            : t("Awaiting confirmation", "待确认");
    panel.innerHTML = `<div data-memory-findings><strong>${h(header)}</strong>
      ${autoAdopted.length ? `<section class="learning-item" data-auto-adopted><strong>${t("Auto-admitted low-risk memories", "自动生效的低风险记忆")} (${autoAdopted.length})</strong><small>${h(autoAdopted.map(topicOrId).join(" · "))}</small></section>` : ""}
      ${skippedRevival.length ? `<section class="learning-item" data-skipped-revival><strong>${t("Blocked by anti-revival ledger", "防复活账本已拦截")} (${skippedRevival.length})</strong><small>${h(skippedRevival.map((s) => s.topic).join(" · "))}</small></section>` : ""}
      ${applied.map((a, idx) => `<section class="learning-item" data-applied-maintenance="${idx}">
        <strong>${t("Auto-applied lossless maintenance", "已自动落地无损整理")} · ${h(term(a.action))}</strong>${a.reason ? ` · ${h(a.reason)}` : ""}
        <small>${h((a.targets ?? []).map(topicOrId).join(" · "))}${a.successor ? ` → ${h(topicOrId(a.successor))}` : ""}</small>
        ${a.takenBackAt
          ? `<small>${t("Taken back", "已收回")} · ${h(new Date(a.takenBackAt).toLocaleString())}</small>`
          : button("maint-take-back", id + "/" + idx, t("Take back", "一键收回"))}
      </section>`).join("")}
      ${items.length ? "" : !hasAutoActivity && !skippedRevival.length ? `<p>${t("No changes suggested.", "没有改动建议。")}</p>` : ""}
      ${items.map((entry, index) => {
        const alreadyApplied = !!body.suggestions && appliedSet.has(appliedKey(entry.action, entry.versions ?? []));
        return `<section class="learning-item">
        ${"topic" in entry ? h(entry.topic) : h(term(entry.action)) + " · " + h(entry.reason)}
        ${alreadyApplied ? `<span class="work-tag">${t("Auto-applied", "已自动落地")}</span>` : ""}
        <blockquote>${h(entry.quote)}</blockquote><small>UTF-8 [${entry.span.start}, ${entry.span.end})</small>
        ${entry.versions?.map(key => h(topicOrId(key))).join(" · ") ?? ""}
        ${review.mode === "on" && body.suggestions && !alreadyApplied ? button("resolve", id + "/" + index, t("Review this change","核对变更")) : ""}
      </section>`;
      }).join("")}</div>`;
  }
  async function resolve(value: string, target: HTMLButtonElement) {
    const [id, key] = value.split("/");
    const review = await api.tool<Finding>("memory_findings", { jobId: id });
    const suggestion = review.findings.suggestions![Number(key)]!;
    const selected = suggestion.versions.map(version);
    const first = selected[0]!;
    const scope = suggestion.action === "promote" ? { kind: "workspace" }
      : suggestion.action === "rescope" ? suggestion.targetScope ?? { kind: "session", id: first.readers[0]!.id }
      : suggestion.action === "merge" ? first.scope : undefined;
    const promote = suggestion.action === "promote" || (suggestion.action === "rescope" &&
      first.scope.kind === "project" && scope?.kind === "workspace");
    const panel = panelFor(target);
    panel.innerHTML = `<form class="learning-item" data-resolve-form>
      <b>${h(suggestion.reason)}</b>
      ${selected.map(v => `<blockquote>${h(v.content ?? "")}</blockquote>`).join("")}
      ${scope ? `<p>${t("Destination", "目标范围")} · ${scope.id ? h(label(scope.id)) : h(term(scope.kind))}</p>` : ""}
      ${promote ? `<label>${t("General wording without project names, room IDs or local paths", "通用正文（去除项目名、房间标识及本机路径）")}
        <textarea name="content" rows="4" required></textarea></label>
        <label><input type="checkbox" name="confirmGeneral" required>${t("This applies across the workspace and contains no project identifiers.", "适用于整个工作区且不含项目专属标识。")}</label>` : ""}
      <label>${t("Decision note", "决定理由")}<input name="reason" required maxlength="480"></label>
      <div class="work-row"><button type="submit" class="button primary">${t("Confirm change", "确认变更")}</button>
      <button type="button" class="button secondary">${t("Cancel", "取消")}</button></div>
    </form>`;
    const form = panel.querySelector<HTMLFormElement>("form")!;
    const content = form.querySelector("textarea");
    if (content) content.value = first.content ?? "";
    form.querySelector<HTMLButtonElement>("button[type=button]")!.onclick = () => {
      panel.replaceChildren();
      target.focus();
    };
    form.onsubmit = event => {
      event.preventDefault();
      event.stopPropagation();
      const reason = form.querySelector<HTMLInputElement>("[name=reason]")!;
      for (const field of [content, reason]) {
        if (field && !field.value.trim()) {
          field.value = "";
          field.reportValidity();
          return;
        }
      }
      if (!form.reportValidity()) return;
      const replacement = scope && { scope, order: suggestion.versions, topic: first.topic,
        ...(promote && { content: content!.value.trim(), confirmPromote: true }) };
      void run(async () => {
        await api.tool("memory_resolve", { jobId: id, suggestion: Number(key), pins: selected.map(pin), reason: reason.value.trim(), replacement });
        await reload();
      });
    };
    (content ?? form.querySelector("input"))?.focus();
  }
  const links = (key: string, citations: Citation[]) => citations.map((s, i) =>
    `<section class="learning-item"><small>${h(s.phase)} · UTF-8 [${s.start}, ${s.end}) · ${h(s.version)}</small>
      ${button("original", key + "/" + i, t("Open cited original","查看引文原件"))}</section>`).join("");
  async function record(key: string, panel: HTMLElement) {
    const data = await api.tool<Study>("curator_record", { key });
    if (data.reflection) {
      const rf = data.reflection;
      panel.innerHTML = `<h4>${t("Post-adoption reflection","采用后反思")} · ${h(rf.verdict)}</h4>
        <p>${h(rf.summary)}</p>
        <small>${t("Independent uses","独立使用次数")} ${rf.uses} · ${t("Age (days)","采用天数")} ${rf.ageDays}</small>
        ${rf.carriers.length ? `<p>${t("Overlapping carriers","重叠载体")} · ${h(rf.carriers.map(c => `${c.kind}: ${c.topic}`).join(", "))}</p>` : ""}
        ${rf.recommendTakeBack ? `<p class="decision-warning"><strong>${t("Did not hold","改进未保持")}</strong> · ${t("Recommend taking back or revising this version.","建议逐条收回或修订此版本。")}</p>` : ""}`;
      return;
    }
    const loss = data.assessment?.decision;
    if (loss) {
      const team = !!data.assessment?.team;
      const eligible = loss.cause === (team ? "team" : "practice");
      const causes: Record<string, string> = {
        none: t("No cause identified", "未发现可归因的问题"), uncertain: t("Cause uncertain", "原因尚不确定"),
        practice: t("Personal method", "个人方法"), team: t("Team strategy", "团队策略"),
        permissions: t("Permissions", "权限限制"), platform: t("Platform", "平台限制"), memory: t("Memory", "记忆"),
      };
      panel.innerHTML = `<strong>${h(causes[loss.cause] ?? loss.cause)}</strong>
        <p>${h(loss.finding)}</p>
        <details><summary>${t("Assessment details", "评估明细")}</summary>
        <small>${t("Hard constraints", "硬性约束")} ${loss.hard} · ${t("Alignment", "目标对齐")} ${loss.align} · ${t("Efficiency", "效率")} ${loss.eff} · ${t("Process", "过程")} ${loss.proc}</small></details>
        ${data.reassessFor ? `<p role="status">${t("This diagnosis concerns another scope. Check the assignment and reauthorize evidence before studying it.","诊断归属与授权范围不同。请先复核分工，再为对应范围授权评损。")}</p>` : ""}
        ${links(key, data.assessment!.spans)}
        ${eligible && !team ? newRequest(key,state.versions.filter(v=>shared(v) && data.assessment?.declared?.includes(v.id)),approved) : ""}
        ${eligible ? `<form data-study>
          <label>${t("Frozen set ID", "冻结题组编号")}<input name="set" required></label>
          <label>${t("Current method", "现行方法")}<select name="baseline">
            <option value="">${t("New method","新方法")}</option>
            ${state.versions.filter(v=>v.mode === (team ? "team" : "individual") && v.active && !shared(v)).map(v=>
              `<option value="${h(v.id)}">${h(v.topic ?? "")}</option>`).join("")}</select></label>
          <details><summary>${t("Combine related assessments","合并相关评损")}</summary>
            ${state.jobs.filter(j=>j.state==="finished" && j.purpose==="learning_evaluator" && j.model && j.model.key!==key)
              .map(j=>`<label><input type="checkbox" name="combine" value="${h(j.model!.key)}">${h(j.model!.key)}</label>`).join("")}
          </details>
          ${data.open ? "" : t("Include another independent occurrence of the same defect.","请合并同一缺陷的另一条独立记录。")}
          <label><input type="checkbox" name="immediate">${t("Run immediately (skip idle wait)","立即总结/优化（跳过空闲等待）")}</label>
          ${button("study", key, t("Preview research","预览研究"))}</form>` : ""}
        ${data.memory ? button("refer", key, t("Refer to MemoryMaintainer","交给记忆维护器")) : ""}`;
      return;
    }
    const v = data.version, p = data.proposal, review = data.review?.result;
    if (!p || !v) {
      panel.textContent = data.finding?.why ?? "";
      return;
    }
    panel.innerHTML = `<h4>${t("1 · Proposed change","1 · 改动与原因")}</h4>
      <p>${h(p.why)}</p><p>${h(p.predicts)}</p><small>${h(p.boundary)}</small>
      <h4>${t("2 · Evidence and replays","2 · 证据与回放")}</h4>
      ${data.requests ? `<p>${t("Requests in this package","合并请求")} · ${data.requests.length}</p>` : ""}
      ${links(key, data.spans ?? [])}
      ${review ? `<p>${h(review.decision)} · ${h(review.reason)}</p>` : button("review",v.id,t("Preview initial review","预览初审"))}
      ${review?.decision === "pass" ? button("replay", v.id, t("View or start replay","查看或开始回放")) : ""}
      <h4>${t("3 · Changes and readers","3 · 变更与读者")}</h4>
      ${v.baseline ? `<del class="context-copy">${h(assetText(version(v.baseline), label))}</del>` : ""}
      <ins class="context-copy">${h(assetText(v, label))}</ins>
      <small>${h(v.readers.map(r => label(r.id)).join(", "))}</small>
      ${data.requests && data.requests.length>1 && v.baseline && v.status==="candidate" ?
         `<details><summary>${t("Exclude a request and re-evaluate","排除一项并重新验证")}</summary>
         ${requestsPanel(v.baseline,data.requests.map(r=>({...r,actor:label(r.reader)})),v.readers.map(r=>label(r.id)),v.id)}</details>` : ""}
      ${(data.recurrences ?? []).map(r => `<p class="decision-warning">${t("Did not hold", "再次出现同类问题")} · ${h(r.finding)}</p>`).join("")}`;
  }
  async function replay(id: string, panel: HTMLElement) {
    const v = version(id);
    type Trials = {
      calibrated: boolean;
      qualified: boolean;
      steps: {
        step: number;
        state?: string;
        stepStatus?: "runnable" | "queued_waiting" | "blocked_dependencies" | "terminal_non_retryable" | "finished";
        retryable?: boolean;
        retryBlockedReason?: string;
        choice: string;
      }[];
      results: { reader: string; partition: string; before?: boolean; after?: boolean; verdict?: string }[];
    };
    const load = () => api.tool<Trials>("replay_report", { ticket: id });
    let result;
    try { result = await load(); }
    catch (e) {
      if (!(e instanceof Error) || e.message !== "replay_unavailable") throw e;
      const { set } = await api.tool<Study>("curator_record", { key: v.study });
      if (!set) throw Error(t("Missing reserved case set","缺少冻结题组"));
      await api.tool("replay_begin", { version: id, hash: v.hash, set, repeats: state.policy.replayRepeats ?? 2 });
      result = await load();
    }
    const next = result.steps.find(s => s.stepStatus ? s.stepStatus === "runnable" : (!s.state || s.state === "failed" || s.state === "cancelled"));
    const waiting = result.steps.filter(s => s.stepStatus === "queued_waiting").length;
    const blocked = result.steps.filter(s => s.stepStatus === "blocked_dependencies").length;
    const terminal = result.steps.filter(s => s.stepStatus === "terminal_non_retryable");
    const statusNotes = [
      waiting ? t(`${waiting} queued/running`, `${waiting} 步已排队或运行中`) : "",
      blocked ? t(`${blocked} awaiting dependencies`, `${blocked} 步依赖未就绪`) : "",
      terminal.length ? t(`${terminal.length} non-retryable (${retryBlockedLabel(terminal[0]?.retryBlockedReason)})`, `${terminal.length} 步终态不可重试（${retryBlockedLabel(terminal[0]?.retryBlockedReason)}）`) : "",
    ].filter(Boolean).join(" · ");
    panel.innerHTML = `<strong>${result.qualified ? t("Qualified","达到门槛") : t("Not established","未证实")}</strong>
      ${result.calibrated ? "" : t("Judge not qualified","裁判未通过校准")}
      ${statusNotes ? `<small>${h(statusNotes)}</small>` : ""}
      ${result.results.map(r => `<p>${h(r.partition)} · ${h(r.reader)} · ${r.before ?? "–"} → ${r.after ?? "–"} · ${h(r.verdict ?? "–")}</p>`).join("")}
      ${next ? button("run-replay", id + "/" + next.step, t("Preview next step","预览下一步") + " · " + next.choice) : ""}`;
  }
  function panelFor(t: HTMLButtonElement) {
    const container = t.closest<HTMLElement>("article, .learning-item, [data-intelligence], [data-calibration-panel]") ?? t.parentElement!;
    let panel = container.querySelector<HTMLElement>(":scope > [data-model-details]:not(.practice-handoff)");
    if (!panel) {
      panel = document.createElement("div");
      panel.dataset.modelDetails = "";
      container.append(panel);
    }
    panel.replaceChildren();
    return panel;
  }
  pane.addEventListener("click", event => {
    const target = (event.target as Element).closest<HTMLButtonElement>("[data-model]");
    if (!target) return;
    event.preventDefault();
    const op = target.dataset.model, key = target.value;
    const grants = target.form ? new FormData(target.form).getAll("grants") : [];
    void run(async () => {
      if (op==="shared-request") {
        if(!target.form?.reportValidity()) return;
        const form=new FormData(target.form);
        await api.tool("curator_request",{assessment:key,baseline:pin(version(String(form.get("baseline")))),
          due:new Date(String(form.get("due"))).toISOString(),grants});
        return reload();
      }
      if (op==="shared-queue") {
        const result=await api.tool<{requests:Parameters<typeof requestsPanel>[1];readers:string[]}>("curator_changes",pin(version(key)));
        panelFor(target).innerHTML=requestsPanel(key,result.requests.map(r=>({...r,actor:r.actor && label(r.actor)})),result.readers.map(label));
        return;
      }
      if (op==="consolidate") {
        if(!target.form?.reportValidity())return;
        const form=new FormData(target.form);
        const requests=form.getAll("request");
        if(!requests.length) throw Error(t("Select a request.","请至少选择一个请求。"));
        return authorize("curator",{intent:{operation:"consolidate",baseline:key,requests,
          set:String(form.get("set")).trim(),splitFrom:target.form.dataset.from||undefined}});
      }
      if (op === "reserve") {
        const file = pane.querySelector<HTMLInputElement>("[data-replay-file]")?.files?.[0];
        if (!file || file.size > 5_000_000) throw Error(t("Select a case file up to 5 MB.","请选择不超过 5 MB 的题组文件。"));
        const data = JSON.parse(await file.text());
        const result = await api.tool<{id: string}>("replay_reserve", data);
        pane.querySelector<HTMLOutputElement>("[data-reserved]")!.value = result.id;
        return;
      }
      if (op === "original") {
        const [id, index] = key.split("/");
        const result = await api.tool<{ before: string; quote: string; after: string }>("curator_original", { key: id, index: Number(index) });
        const box = document.createElement("div");
        box.className = "context-copy";
        box.tabIndex = 0;
        const mark = document.createElement("mark");
        mark.textContent = result.quote;
        box.append(result.before, mark, result.after);
        target.replaceWith(box);
        mark.scrollIntoView({ block: "nearest" });
        return;
      }
      if (op === "trial-result") {
        const panel = panelFor(target);
        const data = await api.tool<{text: string}>("practice_try_result",{jobId:key});
        panel.textContent = t("Trial only · ","仅试用 · ") + data.text;
        return;
      }
      if (op === "try") {
        const panel = panelFor(target);
        if (!state.policy.models?.bindings.replay_execution) {
          panel.textContent = t("Assign a replay execution model in settings.","请先在设置中指定回放执行模型。");
          return;
        }
        if (!approved.length) {
          panel.textContent = t("Grant one original for this trial.","请先为试用授权一份原件。");
          return;
        }
        panel.innerHTML = `<label>${t("Original for one isolated run","隔离试用原件")}<select data-trial>
          ${approved.map(({id,label})=>`<option value="${h(id)}">${label}</option>`).join("")}
          </select></label>${button("confirm-trial",key,t("Preview trial","预览试用"))}`;
        return;
      }
      if (op === "confirm-trial") {
        const grant = target.parentElement!.querySelector<HTMLSelectElement>("[data-trial]")!.value;
        return authorize("practice_try", { ...pin(version(key)), grant });
      }
      if (op === "maint-take-back") {
        const [jobId, indexStr] = key.split("/");
        await api.tool("memory_maintenance_take_back", {
          jobId,
          index: Number(indexStr),
          reason: t("Owner took back automatic memory maintenance", "一键收回自动记忆整理"),
        });
        return reload();
      }
      if (op === "resolve-issue") {
        const [issueKind, issueId, resolution] = key.split("/");
        await api.tool("curator_resolve_issue", {
          kind: issueKind,
          id: issueId,
          ...(resolution ? { resolution } : {}),
        });
        return reload();
      }
      if (op === "resolve-recurrence") {
        const [assessKey, versionId, resolution] = key.split("/");
        await api.tool("curator_resolve_issue", {
          kind: "recurrence",
          id: assessKey,
          version: versionId,
          resolution,
        });
        return reload();
      }
      if (op === "calibration-inspect") {
        type CalStep = {
          step: number;
          action: string;
          index: number;
          state?: string;
          stepStatus?: "runnable" | "queued_waiting" | "blocked_dependencies" | "terminal_non_retryable" | "finished";
          retryable?: boolean;
          retryBlockedReason?: string;
          route?: Route;
        };
        type CalData = {
          plan: CalStep[];
          report: {
            scope: string;
            qualified: boolean;
            complete: number;
            total: number;
            bounds?: Record<string, number>;
            crossFamilyVerified?: boolean;
            realCalibration?: {
              realAA?: { n: number; barActive?: boolean };
              planted?: { n: number; found?: number };
            };
          };
        };
        const data = await api.tool<CalData>("calibration", {});
        const rep = data.report;
        const plan = data.plan ?? [];
        const nextStep = plan.find((s) =>
          s.stepStatus ? s.stepStatus === "runnable" : (!s.state || s.state === "failed" || s.state === "cancelled"),
        );
        const waiting = plan.filter((s) => s.stepStatus === "queued_waiting").length;
        const blocked = plan.filter((s) => s.stepStatus === "blocked_dependencies").length;
        const terminal = plan.filter((s) => s.stepStatus === "terminal_non_retryable");
        const stepNotes = [
          waiting ? t(`${waiting} queued/running`, `${waiting} 步排队/运行中`) : "",
          blocked ? t(`${blocked} blocked by deps`, `${blocked} 步依赖未就绪`) : "",
          terminal.length ? t(`${terminal.length} terminal non-retryable (${retryBlockedLabel(terminal[0]?.retryBlockedReason)})`, `${terminal.length} 步终态不可重试（${retryBlockedLabel(terminal[0]?.retryBlockedReason)}）`) : "",
        ].filter(Boolean).join(" · ");
        const boundsText =
          rep.complete > 0 && rep.bounds
            ? `${t("error bounds", "误差上界")} ` +
              Object.entries(rep.bounds)
                .map(([k, val]) => `${k}=${val.toFixed(3)}`)
                .join(", ")
            : rep.complete === 0
              ? t("pending calibration", "待运行预校准")
              : "";
        const realAaCount = rep.realCalibration?.realAA?.n ?? 0;
        const zh = language() === "zh-CN";
        panelFor(target).innerHTML = `<section class="learning-item" data-calibration-status>
          <strong>${rep.qualified ? t("Judge calibrated", "裁判已通过校准") : t("Calibration incomplete", "裁判尚未完成校准")}</strong>
          <small>${h(term(rep.scope))} · ${rep.complete}/${rep.total} ${t("controls", "对照题")}${boundsText ? ` · ${h(boundsText)}` : ""} · ${t("Real A/A cases", "真实同组对照")} ${realAaCount}</small>
          ${stepNotes ? `<small>${h(stepNotes)}</small>` : ""}
          ${sampleSufficiencyHtml(state.sampleEvidence, zh, { compact: Boolean(state.sampleEvidence?.insufficientEvidence) })}
          ${nextStep ? button("calibration-run-step", String(nextStep.step), t("Preview next calibration step", "预览下一校准步") + ` #${nextStep.step}`) : ""}
        </section>`;
        return;
      }
      if (op === "calibration-run-step") {
        const stepNum = Number(key);
        const preview = await api.tool<Preview>("calibration_preview", { step: stepNum });
        if (!(await confirmAction({
          title: t("Confirm calibration step", "确认运行校准对照"),
          message: t("Send fixed calibration control to ", "将固定校准对照题发送至 ") + destination(preview.route) + "?",
          trigger: target,
        }))) return;
        await api.tool("calibration_run", { step: stepNum, preview: preview.preview });
        return reload();
      }
      if (op === "gain-report") {
        type FamilyJudgment = {
          family: string;
          status: string;
          cases: number;
          of: number;
          soft: number | null;
          hard: number | null;
          broken: string[];
        };
        type CoverageReportView = {
          envFingerprint?: string;
          activeByScope?: Record<string, number>;
          uncovered_scope?: string[];
          neverCheckedCount?: number;
          max_stale_age?: { oldestCheckedAt: string | null; maxStalenessDays: number | null };
          needsRevalidationCount?: number;
          bucketBreakdown?: Record<string, { checked: number; passed: number; failed: number; missing: number }>;
        };
        type GainReport = {
          spec?: string;
          calibrated?: boolean;
          evidenceMode?: string;
          scope?: { mode?: string; ticketId?: string; versionId?: string };
          totalCases?: number;
          totalRuns?: number;
          improvementHoldoutCount?: number;
          studyExcludedCount?: number;
          coverage?: CoverageReportView;
          sampleEvidence?: SampleEvidence;
          verdict?: { verdict?: string; reasons?: string[]; families?: FamilyJudgment[] };
        };
        type ReconcileView = {
          totalCases: number;
          activeCases: number;
          v1LegacyCount: number;
          v2Count: number;
          duplicateRootActors: unknown[];
          mismatchedRuns: unknown[];
          maskedHardRegressions: unknown[];
          projectStarvationWarnings: unknown[];
        };
        type GuardListView = {
          guards: { id: string; source: string; adopted: boolean; resourceLimits: { timeoutMs: number; maxHeapMiB: number } }[];
        };
        const panel = panelFor(target);
        const studiedVersions = state.versions.filter((ver) => Boolean(ver.study));
        const renderGainReport = async (selectedScope: string, selectedSpec: "standard" | "gain") => {
          const args: Record<string, unknown> = { spec: selectedSpec };
          if (selectedScope.startsWith("ticket:")) {
            args.ticketId = selectedScope.slice("ticket:".length);
            args.aggregate = "single_cohort";
          } else if (selectedScope.startsWith("version:")) {
            args.versionId = selectedScope.slice("version:".length);
            args.aggregate = "by_version";
          }
          const [report, reconcileSettled, guardsSettled] = await Promise.all([
            api.tool<GainReport>("learning_gain_report", args),
            api.tool<ReconcileView>("learning_gain_reconcile", {}).then(
              (v) => v,
              () => undefined,
            ),
            ui.snapshot?.modules?.includes("sandbox-guard")
              ? api.tool<GuardListView>("learning_guard_list", {}).then(
                  (v) => v,
                  () => undefined,
                )
              : Promise.resolve(undefined),
          ]);
          const fams = report.verdict?.families ?? [];
          const reasons = report.verdict?.reasons ?? [];
          const overall = report.verdict?.verdict ?? "insufficient";
          const calLabel = report.calibrated === true
            ? t("Calibrated", "已校准")
            : report.calibrated === false
              ? t("Uncalibrated", "未校准")
              : t("Unknown", "未知");
          const scopeLabel = term(report.scope?.mode ?? "all");
          const zh = language() === "zh-CN";
          const humanReasons = [...new Set(reasons.map((code) => formatGainReason(code, zh)).filter(Boolean))];
          const needsCalibration =
            report.calibrated === false ||
            reasons.some((r) => r === "judge_not_calibrated" || /Calibration\.report/i.test(r));
          const ev = report.sampleEvidence ?? state.sampleEvidence;
          const topBannerVisible = Boolean(state.sampleEvidence?.insufficientEvidence);
          const cov = report.coverage;
          const bucketNames: Record<string, [string, string]> = {
            mandatory_invariant: ["Mandatory invariant", "必守不变量"],
            high_risk_recent: ["High-risk recent", "高风险边界"],
            stalest_rotation: ["Stalest rotation", "最久未检轮换"],
            random_holdout: ["Random holdout", "无偏随机留出"],
          };
          const coverageHtml = cov
            ? `<section class="learning-item" data-gain-coverage>
                <strong>${t("Protection coverage transparency", "回归池覆盖透明度")}</strong>
                <small>${t("Never checked", "从未检查")}: ${cov.neverCheckedCount ?? 0} · ${t("Needs revalidation", "待环境复核")}: ${cov.needsRevalidationCount ?? 0} · ${t("Oldest check age", "最久未检")}: ${cov.max_stale_age?.maxStalenessDays !== null && cov.max_stale_age?.maxStalenessDays !== undefined ? `${cov.max_stale_age.maxStalenessDays.toFixed(1)}d` : "–"} · ${t("Uncovered scopes", "未覆盖作用域")}: ${cov.uncovered_scope?.length ?? 0}</small>
                ${
                  cov.bucketBreakdown
                    ? `<small>${Object.entries(cov.bucketBreakdown)
                        .map(([b, st]) => `${h(bucketNames[b] ? t(...bucketNames[b]) : b)}: ${st.checked} (${st.passed}✓/${st.failed}✕)`)
                        .join(" · ")}</small>`
                    : ""
                }
              </section>`
            : "";
          const techRows: string[] = [
            `<div><dt>${t("Verification posture", "校验口径")}</dt><dd>${h(calLabel)}${report.evidenceMode ? ` · ${h(term(report.evidenceMode))}` : ""} · ${h(scopeLabel)}</dd></div>`,
            `<div><dt>${t("Cohort counts", "队列统计")}</dt><dd>${t("Enrolled cases", "入池样本")}: ${report.totalCases ?? 0} · ${t("Runs", "运行")}: ${report.totalRuns ?? 0} · ${t("Holdout", "留出改善题")}: ${report.improvementHoldoutCount ?? 0} · ${t("Study excluded", "源题排除")}: ${report.studyExcludedCount ?? 0} · ${t("Families", "改善族")}: ${fams.length}</dd></div>`,
          ];
          if (ev?.insufficientEvidence) {
            techRows.push(
              `<div><dt>${t("Sample threshold", "样本门槛")}</dt><dd>${zh
                ? `真实同组对照 ${ev.recordedRealAA}/${ev.minRealAA}，已登记保护 ${ev.enrolledProtection}`
                : `${ev.recordedRealAA}/${ev.minRealAA} real A/A checks, ${ev.enrolledProtection} enrolled protection`}</dd></div>`,
            );
          }
          if (reasons.length) {
            techRows.push(`<div><dt>${t("Reason codes", "原始门禁原因")}</dt><dd>${h(reasons.join(", "))}</dd></div>`);
          }
          if (reconcileSettled) {
            techRows.push(
              `<div><dt>${t("Regression reconciliation", "台账只读核对")}</dt><dd>${h(
                `v2=${reconcileSettled.v2Count}, v1=${reconcileSettled.v1LegacyCount}, dupRoots=${reconcileSettled.duplicateRootActors.length}, mismatchedRuns=${reconcileSettled.mismatchedRuns.length}, maskedHard=${reconcileSettled.maskedHardRegressions.length}, starvation=${reconcileSettled.projectStarvationWarnings.length}`,
              )}</dd></div>`,
            );
          }
          if (guardsSettled) {
            techRows.push(
              `<div><dt>${t("Mounted OS-sandbox guards", "已挂载沙箱负向守卫")}</dt><dd>${h(
                guardsSettled.guards.length
                  ? guardsSettled.guards.map((g) => `${g.id} (${g.resourceLimits.timeoutMs}ms / ${g.resourceLimits.maxHeapMiB}MiB)`).join(", ")
                  : t("None mounted", "暂无已挂载守卫"),
              )}</dd></div>`,
            );
          }
          const plainHeadline = needsCalibration
            ? t(
                "Not yet verified — calibrate the judge model before promoting changes.",
                "尚未完成验证——请先完成裁判模型校准，再决定是否采用改动。",
              )
            : overall === "proven"
              ? t(
                  "Verified net gain across independent cases — ready to consider for adoption.",
                  "已在独立样本上验证净收益，可结合业务决定是否采用。",
                )
              : overall === "rejected"
                ? t(
                    "Blocked by regression guard — keep the current version.",
                    "触发退化拦截，建议保持现有版本。",
                  )
                : t(
                    "Not yet verified — collecting more independent accepted work.",
                    "暂未完成验证，正在积累更多独立正式验收样本。",
                  );
          panel.innerHTML = `<section class="learning-item" data-gain-report>
            <div class="work-row">
              <strong>${t("Regression & Gain Gate", "回归与增益门禁")} · ${h(term(overall))}</strong>
              <select data-gain-scope aria-label="${t("Gain report scope", "增益报告范围")}">
                <option value="all" ${selectedScope === "all" ? "selected" : ""}>${t("All cohorts", "全部范围")}</option>
                ${studiedVersions.map((ver) => {
                  const ticketVal = ver.replayEvidence?.ticket ? `ticket:${ver.replayEvidence.ticket}` : `version:${ver.id}`;
                  return `<option value="${h(ticketVal)}" ${selectedScope === ticketVal ? "selected" : ""}>${h(ver.topic ?? ver.id.slice(0, 8))}</option>`;
                }).join("")}
              </select>
              <select data-gain-spec aria-label="${t("Gain spec", "门禁口径")}">
                <option value="standard" ${selectedSpec === "standard" ? "selected" : ""}>${t("Standard", "标准检查")}</option>
                <option value="gain" ${selectedSpec === "gain" ? "selected" : ""}>${t("Gain", "增益检查")}</option>
              </select>
            </div>
            <p data-gain-summary>${h(plainHeadline)}</p>
            ${humanReasons.length ? `<small data-gain-reasons>${humanReasons.map((msg) => h(msg)).join(zh ? "；" : "; ")}</small>` : ""}
            ${needsCalibration ? `<div class="work-row"><button type="button" class="button secondary" data-model="calibration-inspect">${t("Inspect calibration progress", "查看校准进度")}</button></div>` : ""}
            ${sampleSufficiencyHtml(ev, zh, { compact: topBannerVisible })}
            ${coverageHtml}
            ${fams.length ? fams.map((f) => `<div class="learning-item"><strong>${h(f.family)}</strong> · ${h(term(f.status))} · ${f.cases}/${f.of} · ${t("Soft", "软指标")} ${f.soft !== null ? f.soft.toFixed(2) : "–"} · ${t("Hard", "硬指标")} ${f.hard !== null ? f.hard.toFixed(2) : "–"} · ${t("Broken", "未通过")} ${f.broken.length}</div>`).join("") : ""}
            ${techRows.length ? `<details class="tech-details" data-gain-reconcile-guards><summary>${t("Technical details", "技术详情")}</summary><dl>${techRows.join("")}</dl></details>` : ""}
          </section>`;
          const scopeSel = panel.querySelector<HTMLSelectElement>("[data-gain-scope]");
          const specSel = panel.querySelector<HTMLSelectElement>("[data-gain-spec]");
          const reloadGain = () => void run(() => renderGainReport(scopeSel?.value ?? "all", (specSel?.value === "gain" ? "gain" : "standard")));
          if (scopeSel) scopeSel.onchange = reloadGain;
          if (specSel) specSel.onchange = reloadGain;
        };
        await renderGainReport("all", "standard");
        return;
      }
      if (op === "findings") return findings(key, panelFor(target));
      if (op === "resolve") return resolve(key, target);
      if (op === "record") return record(key, panelFor(target));
      if (op === "replay") return replay(key, panelFor(target));
      if (op === "run-replay") {
        const [ticket, step] = key.split("/");
        return authorize("replay", { ticket, step: Number(step) });
      }
      if (op === "capture" || op === "maintenance" || op === "refer") {
        const refs = op === "maintenance" ? [...pane.querySelectorAll<HTMLInputElement>("[data-maintain]:checked")].map(v => v.value)
          : op === "refer" ? (await api.tool<Study>("curator_record", { key })).memory?.refs : grants;
        return authorize("memory_curate", { operation: op === "maintenance" ? "memory_maintenance" : "memory_backfill",
          refs, idempotencyKey: crypto.randomUUID() });
      }
      if (op === "loss") {
        if (!target.form?.reportValidity()) return;
        const d = new FormData(target.form);
        return authorize("curator", { intent: { operation: "assess", workId: d.get("workId"),
          attemptId: d.get("attemptId"), trigger: d.get("trigger"), grants,
          ...(d.has("team") && {team:{members:d.getAll("member"),methods:d.getAll("method")}}) } }, d.has("immediate"));
      }
      if (op === "review") return authorize("curator", { intent: { operation: "review", version: key } });
      if (op === "reflect") return authorize("curator", { intent: { operation: "reflect", version: key } }, true);
      if (op === "study") {
        if (!target.form?.reportValidity()) return;
        const d = new FormData(target.form);
        return authorize("curator", { intent: { operation: "study", assessments: [key,...d.getAll("combine")],
          set: d.get("set"), baseline: d.get("baseline") || undefined } }, d.has("immediate"));
      }
      const v = version(key);
      if (op === "promote") {
        const panel = panelFor(target);
        panel.innerHTML = `<form class="learning-item" data-promote-form>
          <strong>${t("Promote project memory to workspace", "将项目记忆提级至工作空间")}</strong>
          <small>${t("Remove any project names, room IDs, and local filesystem paths before promoting.", "提级前请确认正文已去除项目名、房间号和本机文件路径。")}</small>
          <label>${t("Topic", "主题")}<input name="topic" required maxlength="100"></label>
          <label>${t("Generalized memory text", "通用记忆正文")}<textarea name="content" rows="4" required maxlength="1500"></textarea></label>
          <label>${t("Promotion reason", "提级理由")}<input name="reason" required maxlength="480"></label>
          <label><input type="checkbox" name="retireSource">${t("Retire the original project memory after promoting", "提级后退役原项目记忆")}</label>
          <label><input type="checkbox" name="confirmGeneral" required>${t("Confirm this rule applies across the workspace with no project-local identifiers", "确认此规则跨项目通用且不含项目私有标识")}</label>
          <div class="work-row">
            <button class="button primary" type="submit">${t("Confirm promote", "确认提级")}</button>
            <button class="button secondary" type="button" data-cancel-promote>${t("Cancel", "取消")}</button>
          </div>
        </form>`;
        const form = panel.querySelector<HTMLFormElement>("[data-promote-form]")!;
        form.querySelector<HTMLInputElement>("[name=topic]")!.value = v.topic ?? "general";
        form.querySelector<HTMLTextAreaElement>("[name=content]")!.value = v.content ?? "";
        form.querySelector<HTMLInputElement>("[name=reason]")!.value = t("General rule across projects", "跨项目通用规则");
        form.querySelector<HTMLButtonElement>("[data-cancel-promote]")!.onclick = () => { panel.innerHTML = ""; };
        form.onsubmit = (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          if (!form.reportValidity()) return;
          const fd = new FormData(form);
          void run(async () => {
            await api.tool("memory_promote", {
              pin: pin(v),
              topic: String(fd.get("topic") ?? "").trim(),
              content: String(fd.get("content") ?? "").trim(),
              reason: String(fd.get("reason") ?? "").trim(),
              confirmGeneral: fd.has("confirmGeneral"),
              ...(fd.has("retireSource") ? { retireSource: true } : {}),
            });
            await reload();
          });
        };
        return;
      }
      if (op === "correct") {
        const content = await promptInput({
          title: t("Correct excerpt", "纠正摘录"),
          label: t("Correct the excerpt using the original", "按原件纠正摘录"),
          initialValue: v.content ?? "",
          multiline: true,
          required: true,
          maxLength: 1500,
          confirmLabel: t("Save correction", "保存纠正"),
          trigger: target,
        });
        if (!content?.trim()) return;
        await api.tool("memory_propose", { assetId: v.assetId, expectedRevision: v.revision, grants: v.activeGrants,
          kind: v.kind, content, topic: v.topic, scope: v.scope, expiresAt: v.expiresAt, requires: v.requires });
        return reload();
      }
      if (op === "outputs") {
        const row = target.closest<HTMLElement>(".work-row")!;
        const open = row.nextElementSibling;
        if (open?.matches(".practice-handoff")) {
          open.remove();
          target.setAttribute("aria-expanded", "false");
          return;
        }
        const data = await api.tool<{ eligible: string[]; current: string[]; preview: string }>(
          "practice_outputs_preview", pin(v));
        if (!target.isConnected) return;
        const form = document.createElement("form");
        form.className = "practice-handoff";
        form.dataset.modelDetails = "";
        form.innerHTML = `<fieldset><legend>${t("Who can receive this work?", "谁可以接收工作成果？")}</legend>
          <small>${t("Recipients can review the output. The method stays private.",
            "成员只能接收分配给自己的成果，无法查看个人方法。")}</small>
          <div class="handoff-members">${data.eligible.map(id => `<label><input type="checkbox" name="recipient" value="${h(id)}"
            ${data.current.includes(id) ? "checked" : ""}>${h(label(id))}</label>`).join("") ||
            `<small>${t("No other member can read all the sources.", "暂无可读取全部依据的其他成员。")}</small>`}</div>
          </fieldset>
          <small data-handoff-warning hidden>${t("Removing a member also revokes their access to earlier handoffs.",
            "移除成员也会撤回其对先前交接成果的访问权。")}</small>
          <div class="work-row"><button type="submit" class="button primary">${t("Save", "保存")}</button>
          <button type="button" class="button secondary" data-handoff-cancel>${t("Cancel", "取消")}</button></div>`;
        const selected = () => new FormData(form).getAll("recipient").map(String);
        const save = form.querySelector<HTMLButtonElement>("button[type=submit]")!;
        const warning = form.querySelector<HTMLElement>("[data-handoff-warning]")!;
        const update = () => {
          const members = selected();
          const removed = (v.workOutputRecipients ?? []).some(id => !members.includes(id));
          warning.hidden = !removed;
          save.disabled = !removed && members.every(id => data.current.includes(id));
        };
        form.onchange = update;
        update();
        form.querySelector<HTMLButtonElement>("[data-handoff-cancel]")!.onclick = () => {
          form.remove();
          target.setAttribute("aria-expanded", "false");
          target.focus();
        };
        form.onsubmit = event => {
          event.preventDefault();
          if (save.disabled) return;
          const recipients = selected();
          void run(async () => {
            if (
              recipients.some(id => !data.current.includes(id)) &&
              !(await confirmAction({
                title: t("Confirm work handoff sharing", "确认共享方法产出"),
                message: t("Have you reviewed this method and confirmed its outputs are safe to share with the selected members?",
                  "已核对完整方法，确认产出可交给所选成员且不含私密材料？"),
                trigger: save,
              }))
            ) return;
            await api.tool("practice_outputs", { ...pin(v), preview: data.preview, recipients,
              reason: recipients.length ? "Owner reviewed Work handoffs" : "Owner revoked Work handoffs" });
            await reload();
          });
        };
        target.setAttribute("aria-expanded", "true");
        row.after(form);
        form.scrollIntoView({ block: "nearest" });
        return;
      }
      if (op === "history") {
        const panel = panelFor(target);
        type Edits = { version: string; changes: { id: string; before?: object; after?: object }[] }[];
        const edits = await api.tool<Edits>("practice_history", pin(v));
        for (const edit of edits) for (const change of edit.changes) {
          const group = document.createElement("section");
          group.innerHTML = `<h4>${h(change.id)}</h4>
            <del class="context-copy">${h(formatRuleChangeSummary(change.before))}</del>
            <ins class="context-copy">${h(formatRuleChangeSummary(change.after))}</ins>
            <details class="tech-details"><summary>${t("Technical details", "技术详情")}</summary><pre class="context-copy">${h(JSON.stringify({ before: change.before ?? null, after: change.after ?? null }, null, 2))}</pre></details>`;
          const undo = document.createElement("button");
          undo.className = "button secondary";
          undo.type = "button";
          undo.textContent = t("Take back this change","收回本条改动");
          undo.onclick = () => void run(async () => {
            const reason = await promptInput({
              title: t("Take back change", "收回改动"),
              label: t("Why are you taking it back?", "填写收回理由"),
              required: true,
              maxLength: 480,
              confirmLabel: t("Take back", "确认收回"),
              trigger: undo,
            });
            if (!reason?.trim()) return;
            await api.tool("take_back", { ...pin(v), introduced: edit.version, ruleId: change.id, reason });
            await reload();
          });
          group.append(undo);
          panel.append(group);
        }
      }
    });
  });
}
