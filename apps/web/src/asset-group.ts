import { bi } from "./locale.js";
import { confirmAction } from "./confirm-dialog.js";
import { escapeHtml as h } from "./format.js";
import type { Version } from "./learning-model.js";
const t = bi;
const unit=(v:Version)=>v.mode!=="memory" && !(v.mode==="individual" && v.companion);
const affected=(v:Version,versions:Map<string,Version>)=>[v,...(v.atomic??[]).map(p=>versions.get(p.version)!)];
const title=(v:Version)=>v.topic??t("Protected version","受保护版本");
export function groupControls(v:Version, versions:Map<string,Version>, label:(id:string)=>string) {
  if(!unit(v))return "";
  if(v.atomic){
    const others=affected(v,versions).filter(x=>x.id!==v.id);
    return `<aside class="decision-warning">${t("A decision applies to this entire set","以下版本将随此决定一同变更")}
      ${others.map(x=>`<p>${h(title(x))} · ${h(x.readers.map(r=>label(r.id)).join(", "))} · ${h(x.hash.slice(0,12))}</p>`).join("")}
      </aside>`;
  }
  if(v.status!=="candidate" || !(v.jointQualified??v.qualified) || v.conflict)return "";
  const available=[...versions.values()].filter(x=>x.assetId!==v.assetId && unit(x) && x.status==="candidate"
    && (x.jointQualified??x.qualified) && x.supported && !x.conflict);
  if(!available.length)return "";
  return `<details data-bundle><summary>${t("Adopt other reviewed versions together","一并采用其他已审版本")}</summary>
    <p>${t("Review the separate evidence for every change. The whole selection will be adopted or undone together.",
      "请逐项查看验证证据。勾选后，整组版本将一同采用、一同收回。")}</p>
    ${available.map(x=>`<label><input type="checkbox" data-together value="${h(x.id)}">
      ${h(title(x))} · ${h(x.readers.map(r=>label(r.id)).join(", "))} · ${h(x.hash.slice(0,12))}
      ${x.companion?" + "+h(title(versions.get(x.companion.version)!)):""}</label>`).join("")}</details>`;
}
export async function groupDecision(card:HTMLElement, v:Version, versions:Map<string,Version>, action:string, trigger?: HTMLElement | null){
  const selected=v.atomic ? affected(v,versions).filter(x=>x.id!==v.id && unit(x)) :
    action==="adopt"?Array.from(card.querySelectorAll<HTMLInputElement>("[data-together]:checked"),n=>versions.get(n.value)!):[];
  if (!selected.length)return;
  const list=[v,...selected].flatMap(x=>[x,...(x.companion?[versions.get(x.companion.version)!]:[])]);
  if(!(await confirmAction({
    title: t("Confirm grouped decision", "确认批量决定"),
    message: t("Confirm the same decision for every listed version","确认对以下所有版本执行相同决定")+"\n"+
      list.map(x=>title(x)+" · "+x.hash.slice(0,12)).join("\n"),
    trigger,
  })))return null;
  return selected.map(x=>({assetId:x.assetId,version:x.id,hash:x.hash,expectedRevision:x.revision,companion:x.companion}));
}
