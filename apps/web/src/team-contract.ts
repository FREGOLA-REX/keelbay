import { escapeHtml as h } from "./format.js";
import { language } from "./locale.js";

type Duty = { member: string; responsibility: string; tools: string[]; originals?: number[]; decisions?: string[] };
export type Contract = {
  when: Record<string,string>;
  mode: "solo" | "parallel" | "serial" | "compare";
  primary: string;
  review: "self" | "independent" | "blind";
  duties: Duty[];
  handoff: string;
  disagreement: string;
  refuse: string;
};
export type Policy = { members: string[]; contracts: Contract[]; alternatives?: Contract[][] };
const t = (en: string, zh: string) => language()==="zh-CN"?zh:en;
export function modeName(mode: Contract["mode"]) {
  return {
    solo:t("One member","单人直做"), parallel:t("Parallel contributions","并行分工"),
    serial:t("Sequential handoffs","串行交接"), compare:t("Independent answers","独立比较"),
  }[mode];
}
export const conditions = (c: Contract) => Object.entries(c.when).map(([k,v])=>k+" = "+v).join(" · ");
function capability(name:string){
  const descriptions:Record<string,string>={
    keelbay_work_get:t("Read assignment","读取派活"),
    keelbay_work_open:t("Open work inputs","打开工作输入"),
    keelbay_work_submit:t("Submit work","交付工作"),
    keelbay_read:t("Read an original","读取原件"),
    keelbay_memory_search:t("Search memory","检索记忆"),
  };
  return descriptions[name]??name;
}
export function describeContract(c: Contract,label:(id:string)=>string) {
  return [
    conditions(c)+" · "+modeName(c.mode),
    t("Primary","主责")+" · "+label(c.primary),
    t("Review","复核")+" · "+({blind:t("Sealed first answer","盲审首稿封存"),
      independent:t("Independent","独立复核"),self:t("Self-check","自检")})[c.review],
    ...c.duties.map(d=>[label(d.member),d.responsibility,...d.tools.map(capability),
      ...(d.originals ? [t("Originals","原件")+" "+d.originals.map(i=>i+1).join(", ")] : []),
      ...(d.decisions??[])].join(" · ")),
    t("Handoff","交接")+" · "+c.handoff,t("Disagreement","分歧处理")+" · "+c.disagreement,
    t("Decline","拒绝条件")+" · "+c.refuse,
  ].join("\n");
}

export function editor(){
  return `<fieldset data-contract><legend>${t("Before work starts","执行前约定")}</legend>
    <div class="work-row">
      <label>${t("Fact name","条件名称")}<input name="fact" maxlength="48" placeholder="schema"></label>
      <label>${t("Exact value","精确值")}<input name="value" maxlength="100" placeholder="v1"></label>
    </div>
    <label>${t("Organization","分工方式")}<select name="mode">
      ${(["compare","solo","parallel","serial"] as const).map(m=>`<option value="${m}">${modeName(m)}</option>`).join("")}
    </select></label>
    <label>${t("Primary","主责成员")}<select name="primary"></select></label>
    <label><input type="checkbox" name="blind">${t("Seal an isolated first answer before comparison","比较前先隔离并封存复核首稿")}</label>
    <label>${t("Handoff and required evidence","交接内容与所需证据")}<textarea name="handoff"></textarea></label>
    <label>${t("Where to verify a disagreement","意见不一致时向谁补证")}<input name="disagreement"></label>
    <label>${t("When to decline","应当拒绝的条件")}<input name="refuse"></label>
    <details data-policy-editor><summary>${t("Multiple contracts and local alternatives","多项约定与本地替代方案")}</summary>
      <p>${t("A complete JSON policy replaces the fields above. Member IDs are local to this room.",
        "完整的 JSON 策略会替代以上字段。请使用当前房间的成员编号。")}</p>
      <small data-member-ids></small>
      <label>${t("Full team policy","完整团队策略")}<textarea name="policy" spellcheck="false"></textarea></label></details>
  </fieldset>`;
}
export function readPolicy(data:FormData,members:string[],reviewer:string):Policy {
  const get=(name:string)=>String(data.get(name)??"").trim();
  if(get("policy")) return JSON.parse(get("policy"));
  const primary=get("primary"),mode=get("mode") as Contract["mode"];
  if(!members.includes(primary)) throw Error(t("Choose a primary among the authors.","请从执行成员中选择主责人。"));
  const review=mode==="solo"?"self":data.has("blind")?"blind":"independent";
  if(mode==="solo"&&data.has("blind"))throw Error(t("Blind review needs a separate member.","盲审需要独立复核人。"));
  const handoff=get("handoff"),disagreement=get("disagreement"),refuse=get("refuse");
  if(!get("fact")||!get("value")||!handoff||!disagreement||!refuse)
    throw Error(t("Complete the condition, handoff, dispute and refusal fields.","请填全条件、交接、分歧处理和拒绝条件。"));
  const seats=mode==="solo"?[primary]:[...members,reviewer];
  const duties=seats.map(member=>({member,tools:["keelbay_work_get"],responsibility:
    member===reviewer?t("Check each original and resolve gaps.","核验原件，处理证据缺口。"):
    member===primary?t("Prepare the primary result.","负责主要结果。"):t("Supply independent evidence.","独立提供证据。")}));
  return {members,contracts:[{when:{[get("fact")]:get("value")},mode,primary,review,duties,handoff,disagreement,refuse}]};
}
export function configureEditor(form:HTMLFormElement,members:string[],label:(id:string)=>string,current?:string) {
  const choice=form.querySelector<HTMLSelectElement>("[name=primary]")!;
  choice.innerHTML=members.map(m=>`<option value="${h(m)}">${h(label(m))}</option>`).join("");
  form.querySelector<HTMLElement>("[data-member-ids]")!.textContent=members.map(m=>label(m)+" · "+m).join(" / ");
  const full=form.querySelector<HTMLTextAreaElement>("[name=policy]")!;
  full.value=current??"";
  form.querySelector<HTMLDetailsElement>("[data-policy-editor]")!.open=!!current;
}
