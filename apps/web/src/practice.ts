import { language } from "./locale.js";
import { escapeHtml as h } from "./format.js";

const local = (en: string, zh: string) => language() === "zh-CN" ? zh : en;
const labels = () => ({
  instructions: local("Instructions", "操作说明"),
  applies: local("When to use", "适用条件"),
  excludes: local("When to skip", "不适用条件"),
  principle: local("Decision rule", "判断原则"),
  except: local("Exceptions", "例外"),
  verify: local("Checks in order", "核对顺序"),
  stop: local("When to stop", "停止条件"),
  reference: local("Reference material for this Skill", "技能参考材料"),
  verifier: local("Optional format specification (JSON)", "可选的格式校验配置（JSON）"),
});

export function practiceForm() {
  const all = Object.entries(labels());
  const mainFields = all
    .filter(([name]) => name !== "verifier")
    .map(([name, label]) =>
      `<label>${h(label)}<textarea name="${name}" rows="2" ${name === "reference" ? "" : "required"}></textarea></label>`);
  const verifierLabel = labels().verifier;
  return `<fieldset><legend>${local("Working method", "工作方法")}</legend>
    <label>${local("Asset", "资产类型")}<select name="kind"><option value="skill">Skill</option><option value="playbook">Playbook</option></select></label>
    ${mainFields.join("")}
    <details class="tech-details" data-verifier-field><summary>${h(verifierLabel)}</summary>
      <label>${h(verifierLabel)}<textarea name="verifier" rows="2"></textarea></label>
    </details></fieldset>`;
}
type Rule = { id: string; principle: string; except: string; verify: string; stop: string };
type Method = {
  kind: string;
  instructions: string;
  applies: string;
  excludes: string;
  rules: Rule[];
  references?: { title: string; body: string }[];
  verifier?: object;
  execution?: string[];
};
export function fillPractice(form: HTMLFormElement, content?: string) {
  const old: Method | undefined = content && JSON.parse(content);
  const data = {
    kind: old?.kind ?? "skill", instructions: old?.instructions, applies: old?.applies, excludes: old?.excludes,
    ...old?.rules?.[0], reference: old?.references?.[0]?.body, verifier: old?.verifier && JSON.stringify(old.verifier),
  };
  for (const [name, value] of Object.entries(data)) {
    const field = form.elements.namedItem(name);
    if (field && "value" in field) field.value = String(value ?? "");
  }
}

export function readPractice(get: (name: string) => string, content?: string) {
  const old: Method | undefined = content && JSON.parse(content);
  const kind = get("kind");
  const rule = { id: old?.rules?.[0]?.id ?? "first", principle: get("principle"), except: get("except"),
    verify: get("verify"), stop: get("stop") };
  const method: Method = {
    kind, instructions: get("instructions"), applies: get("applies"), excludes: get("excludes"),
    rules: [rule, ...(old?.rules?.slice(1) ?? [])],
  };
  if (kind === "skill") {
    if (!get("reference")) throw Error(local("Add the Skill reference.", "请填写技能参考材料。"));
    method.references = [{ title: old?.references?.[0]?.title ?? get("topic"), body: get("reference") },
      ...(old?.references?.slice(1) ?? [])];
    method.execution = old?.execution;
  }
  if (get("verifier")) method.verifier = JSON.parse(get("verifier"));
  return method;
}

export function describePractice(method: Method) {
  const name = labels();
  if (!method.rules?.length) return local("Archived format specification", "已归档的格式配置");
  return [method.instructions, name.applies + " · " + method.applies, name.excludes + " · " + method.excludes,
    ...method.rules.flatMap((r, i) => [(i + 1) + ". " + r.principle, name.except + " · " + r.except,
      name.verify + " · " + r.verify, name.stop + " · " + r.stop]),
    ...(method.references ?? []).map(r => r.title + " · " + r.body),
    ...(method.execution ?? [])].join("\n");
}
