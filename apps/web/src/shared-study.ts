import { language } from "./locale.js";
import { escapeHtml as h } from "./format.js";
import type { Version } from "./learning-model.js";

const t=(en:string,zh:string)=>language()==="zh-CN"?zh:en;
export type Pending={key:string;reader:string;due:string;records:{text:string}[]};
export type Coverage={total:number;steps:number;coverage:{reader:string;count:number;protections:number}[]};
export const shared=(v:Version)=>v.kind==="skill" && v.active && v.readers.length>1;
const control=(name:string,value:string,label:string)=>
  `<button class="button secondary" type="button" data-model="${name}" value="${h(value)}">${label}</button>`;

export function newRequest(key:string,skills:Version[],choices:{id:string;label:string}[]) {
  if (!skills.length) return "";
  return `<details><summary>${t("Request a shared revision","提出共享修订")}</summary><form data-request>
    <label>${t("Applied skill","已使用的技能")}<select name="baseline">
    ${skills.map(v=>`<option value="${h(v.id)}">${h(v.topic??"")}</option>`).join("")}</select></label>
    <label>${t("Consolidation date (local time)","收口时间（本地时间）")}<input type="datetime-local" name="due" required></label>
    <p>${t("Select the same approved feedback for every reader. Private work stays out of the shared proposal.",
      "为每位读者选择同一份反馈的授权。私有工作记录不进入共享提案。")}</p>
    ${choices.map(c=>`<label><input type="checkbox" name="grants" value="${h(c.id)}">${c.label}</label>`).join("")}
    ${control("shared-request",key,t("Queue request","登记请求"))}</form></details>`;
}
type Request = {key:string;due?:string;actor?:string;unavailable?:boolean;records?:{text:string}[]};
export function requestsPanel(id:string,rows:Request[],readers:string[],splitFrom?:string){
  const locked=rows.some(r=>r.unavailable) && !splitFrom;
  return `<form data-package data-baseline="${h(id)}" data-from="${h(splitFrom??"")}">
    <strong>${t("Required readers","必验读者")} · ${h(readers.join(", "))}</strong>
    <p>${t("A new combination requires a fresh reserved set. Review the projected calls before scheduling.",
      "新组合需要独立冻结的题组。安排研究前请核对预计调用。")}</p>
    ${rows.map(r=>`<label><input type="checkbox" name="request" value="${h(r.key)}" ${r.unavailable?"disabled":"checked"}>
      ${r.unavailable?t("Access changed","授权有变"):h(r.actor??"")+" · "+h(new Date(r.due!).toLocaleString(language()))}
      ${(r.records??[]).map(e=>`<blockquote>${h(e.text)}</blockquote>`).join("")}</label>`).join("")}
    ${rows.length && !locked ? `<label>${t("Fresh reserved set ID","新冻结题组编号")}<input name="set" required></label>
      ${control("consolidate",id,splitFrom?t("Preview subset","预览拆包重评"):t("Preview consolidated study","预览整包研究"))}`
        : t("No complete authorized batch.","当前没有授权完整的批次。")}</form>`;
}
export function estimate(projected?:Coverage,notBefore?:number) {
  if(!projected || !notBefore)return "";
  return [
    t("Earliest start","最早开始")+" · "+new Date(notBefore).toLocaleString(),
    t("Projected calls including review and replays","预计总调用（含初审和回放）")+" · "+projected.total,
    ...projected.coverage.map(c=>c.reader+" · "+t("cases","任务")+" "+c.count+" · "+t("protected","保护")+" "+c.protections),
    t("This schedules research only. Other steps still require authorization.","仅安排研究，后续步骤仍需授权。"),
  ].join("\n")+"\n";
}
