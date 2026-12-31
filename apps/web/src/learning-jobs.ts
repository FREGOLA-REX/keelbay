import type { Learning } from "./learning-model.js";
import { jobTools } from "./learning-actions.js";
import { action } from "./learning-versions.js";
import { modelRole } from "./learning-settings.js";
import { escapeHtml as h } from "./format.js";
import { labels, language, tr } from "./locale.js";

export const pendingJob = (j: Learning["jobs"][number]) => ["running", "queued"].includes(j.state);
const descriptions = labels<string>({
  scheduled: "Scheduled", foreground: "Waiting for idle time", daily_budget: "Daily limit reached",
  assignment: "Work in progress", verification: "Waiting for verification", disabled: "Disabled",
  owner: "Stopped", extract: "Extract excerpts", independent_evaluation: "Independent evaluation",
  checkpoint_rejected: "Checkpoint rejected", queued: "Queued", cancelled: "Cancelled", finished: "Finished",
  failed: "Failed", paused: "Paused",
});
export const describe = (value: string) => {
  const terms: Record<string, [string, string]> = {
    running: ["Running", "进行中"], not_sent: ["Not sent", "未发送"], reserved: ["Reserved", "已预留"],
    unknown: ["Usage unknown", "消耗未知"], settled: ["Settled", "已结算"],
    authorization_changed: ["Access changed", "授权已变更"], authentication_required: ["Sign in required", "需要重新登录"],
    source_changed: ["Source changed", "来源已变更"], idempotency_conflict: ["Request conflicts with a previous submission", "请求与已提交内容冲突"],
    memory_capture: ["Memory capture", "记忆提取"], team: ["Team strategies", "团队策略"],
    individual: ["Personal methods", "个人方法"], memory: ["Memory", "记忆"], verify: ["Verification", "核验"],
    replay: ["Replay", "回放"], study: ["Study", "研习"], review: ["Review", "评审"],
  };
  return h(modelRole(value) ?? terms[value]?.[language() === "zh-CN" ? 1 : 0] ?? descriptions[value] ?? value.replaceAll("_", " "));
};

export function backgroundJobs(state: Learning) {
  const zh = language() === "zh-CN";
  return `<details><summary>${tr("Background jobs")} · ${state.jobs.length}</summary>
 ${state.unresolved ? `<p>${zh ? "消耗未知，仍占用预算" : "Usage unknown, budget still reserved"} · ${state.unresolved}</p>` : ""}
 ${state.jobs.map(j => {
   const receipt = j.model?.receipt;
   return `<div class="learning-item">${describe(j.purpose)} · ${describe(j.state)} · ${j.cursor}/${j.steps}
     ${j.model ? `<small>${h(j.model.route.model)} · ${h(j.model.route.effort)} · ${describe(j.model.charge ?? "")}
     ${j.state==="queued" && j.model.notBefore ? (zh?"最早开始":"Earliest start")+" · "+h(new Date(j.model.notBefore).toLocaleString()) : ""}
     ${receipt?.usage ? `${zh ? "输入" : "Input"} ${receipt.usage.input} · ${zh ? "输出" : "Output"} ${receipt.usage.output} tokens · ${(receipt.durationMs / 1000).toFixed(1)} s` : ""}</small>` : ""}
     ${jobTools(j)}
     ${pendingJob(j) ? action("stop", tr("Cancel"), j.id) : describe(j.reason ?? "")}
     ${j.purpose === "verify" && j.state === "finished" ? action("verified", zh ? "核对引文" : "Open verified quote", j.id) : ""}
   </div>`;
 }).join("")}</details>`;
}
