import { describePractice, fillPractice, practiceForm, readPractice } from "./practice.js";
import { language, tr, type Label } from "./locale.js";
import { teamText, teamForms } from "./team.js";
import { api } from "./api.js";
import { escapeHtml as h } from "./format.js";
import type { Grant } from "./context-model.js";
import type { Learning, Version } from "./learning-model.js";

import { actualWork, comparisonName, evaluationState, transferComparison, type Report } from "./evaluation-report.js";

const formats: Record<string, Label> = {
  money: "Two decimal places",
  required: "Present",
  integer: "Integer",
  nonempty: "Non-empty text",
  date: "ISO date",
  boolean: "Boolean",
  sha256: "SHA-256",
};
function formatMethodRole(role: string, zh: boolean): string {
  if (!zh) return role;
  const zhRoles: Record<string, string> = {
    coordinator: "统筹",
    lead: "统筹",
    worker: "执行",
    author: "编写",
    builder: "实现",
    reviewer: "复核",
    auditor: "审计",
    verifier: "验证",
  };
  return zhRoles[role.toLowerCase()] ?? role;
}
function formatPlanningMethod(content: string): string {
  try {
    const data = JSON.parse(content);
    if (data && typeof data === "object" && data.kind === "method") {
      const zh = language() === "zh-CN";
      const lines = [
        data.applies ? `${zh ? "适用范围" : "Applies to"}: ${data.applies}` : "",
        data.excludes ? `${zh ? "排除条件" : "Excludes"}: ${data.excludes}` : "",
        data.instructions ?? "",
        data.requires?.roles?.length
          ? `${zh ? "所需角色" : "Roles"}: ${data.requires.roles.map((r: string) => formatMethodRole(String(r), zh)).join(zh ? "、" : ", ")}`
          : "",
        data.requires?.tools?.length ? `${zh ? "所需工具" : "Tools"}: ${data.requires.tools.join(", ")}` : "",
      ].filter(Boolean);
      return lines.join("\n");
    }
  } catch {
    return content;
  }
  return content;
}
export function agentOptionText(kind: string, content: string): string {
  if (!content) return "";
  if (kind === "skill" || kind === "playbook") {
    try {
      return methodText(kind, content);
    } catch {
      return content;
    }
  }
  if (kind === "method") return formatPlanningMethod(content);
  return content;
}
export function assetText(v: Version, label: (id: string) => string) {
  if (!v.content) return "";
  if (v.mode === "memory") {
    if (v.kind === "method") return formatPlanningMethod(v.content);
    return v.content;
  }
  if (v.mode === "team") return teamText(v, label);
  return methodText(v.kind, v.content);
}
export function methodText(kind: string, content: string) {
  const data = JSON.parse(content);
  const body = describePractice(data);
  if (kind === "playbook" && data.verifier)
    return body + "\n" + tr("Include these report sections on every applicable assignment") + "\n" + data.verifier.sections.join(" · ");
  if (kind === "skill" && data.verifier)
    return body + "\n" + data.verifier.checks
      .map((c: { field: string; format: string }) => c.field + " · " + (formats[c.format] ? tr(formats[c.format]) : c.format))
      .join("\n");
  return body;
}
const option = (id: string, label: string) => `<option value="${h(id)}">${h(label)}</option>`;
export const readLabel = () => language() === "zh-CN" ? "查看原件" : "Read";
const read = (id: string) =>
  `<button type="button" class="button secondary" data-learning="source" value="${h(id)}">${readLabel()}</button>`;
// Reading or selecting text must never toggle consent to include an example.
export function sourceOption(g: Grant, source: (id: string) => string, selected = false) {
  return `<div class="learning-item"><label><input type="checkbox" name="grants" value="${h(g.id)}" ${selected ? "checked" : ""}> ${source(g.id)}</label> ${read(g.id)}</div>`;
}
type Example = {
  id: string;
  kind: "team" | "skill" | "playbook";
  members?: string[];
  labelled: boolean;
  holdout: boolean;
  trained: boolean;
};
export type ExampleGrant = Grant & Example;
export async function eligible(mode: string, grants: Grant[], enabled: string[]) {
  const rows: ExampleGrant[] = [];
  if (!enabled.includes(mode)) return rows;
  for (let start = 0; start < grants.length; start += 96) {
    const batch = grants.slice(start, start + 96);
    const inputs = new Map(batch.map((g) => [g.id, g]));
    const examples = await api.tool<Example[]>(mode + "_examples", { grants: [...inputs.keys()] });
    for (const example of examples) rows.push({ ...inputs.get(example.id)!, ...example });
  }
  return rows;
}
export async function evaluations(
  state: Learning,
  grants: Grant[],
  rooms: { id: string; title: string }[],
  source: (id: string) => string,
  label: (id: string) => string,
) {
  const settings = state.policy.enabled;
  const pick = (g: Grant) => sourceOption(g, source);
  const [individualExamples, teamExamples] = await Promise.all([
    eligible("individual", grants, settings),
    eligible("team", grants, settings),
  ]);
  const team = teamForms(
    teamExamples.filter((g) => !g.holdout),
    state.versions,
    label,
    pick,
    grants,
    source,
  );
  const exampleChoice = (g: ExampleGrant, training: boolean) =>
    g.labelled
      ? pick(g)
      : `<section class="learning-item example-choice">${pick(g)}
       <select aria-label="${tr("Expected outcome")}" name="label-${h(g.id)}">${option("", tr("Choose the expected outcome"))}${training ? "" : option("protect", tr("Valid · protect this case"))}${option("pass", tr("Valid"))}${option("flag", tr("Should be flagged"))}</select>
    </section>`;
  function updateFields(form: HTMLFormElement) {
    const selected = (form.elements.namedItem("base") as HTMLSelectElement | null)?.value;
    const base = state.versions.find((v) => v.id === selected);
    const room = form.elements.namedItem("room") as HTMLSelectElement;
    room.value = base?.scope.kind === "room" ? base.scope.id! : "";
    room.disabled = !!base;
    fillPractice(form, base?.content);
    (form.elements.namedItem("topic") as HTMLInputElement).value = base?.topic ?? "";
    for (const field of form.querySelectorAll<HTMLInputElement>("[name=grants]")) {
      field.checked = !!base?.grants.includes(field.value);
      const label = form.elements.namedItem("label-" + field.value) as HTMLSelectElement | null;
      if (label) label.value = base?.trainingLabels?.[field.value]?.expected ?? "";
    }
  }
  function prepare() {
    if (!settings.includes("individual")) return "";
    const choices = individualExamples.filter((g) => !g.projectId && !g.holdout);
    const existing = state.versions.filter((v) => v.mode === "individual" && v.active);
    return `<details data-skills><summary>${tr("Write a method")}</summary>
      <p>${tr("Describe the method and its exceptions. A format check can verify structure only.")}</p>
      ${
        !choices.length
          ? `<p>${tr("Allow learning from specific originals in History first.")}</p>`
          : `<form data-individual>
       ${existing.length ? `<label>${tr("Version")}<select name="base">${option("", tr("New proposal"))}${existing.map((v) => option(v.id, tr("Revise") + " · " + v.topic)).join("")}</select></label>` : ""}
       <label>${tr("Scope")}<select name="room">${option("", tr("Private to this session"))}${rooms.map((r) => option(r.id, r.title)).join("")}</select></label>
       <label>${tr("Topic")}<input name="topic" required maxlength="100" placeholder="${tr("Refund")}"></label>
       ${practiceForm()}
       <fieldset><legend>${tr("Learning examples")}</legend>${choices.map((g) => exampleChoice(g, true)).join("")}</fieldset>
       <button class="button primary">${tr("Propose method")}</button>
       </form>`
      }
    </details>`;
  }
  async function submit(form: HTMLFormElement) {
    if (form.hasAttribute("data-team")) return team.propose(form);
    const data = new FormData(form);
    const ids = data.getAll("grants").map(String);
    const get = (key: string) => String(data.get(key) ?? "").trim();
    const labels: Record<string, { expected: string; protected: boolean }> = {};
    for (const id of ids) {
      const value = get("label-" + id);
      if (form.dataset.evaluate && data.has("label-" + id) && !value) throw Error(tr("Choose the expected outcome for each selected example."));
      if (value) labels[id] = { expected: value === "flag" ? "flag" : "pass", protected: value === "protect" };
    }
    const v = state.versions.find((v) => v.id === form.dataset.evaluate);
    if (v) {
      const saved = form.dataset.resume ? JSON.parse(form.dataset.resume) : undefined;
      if (!saved && ids.length < 3) throw Error(tr("Choose at least three independent cases per reader."));
      await api.tool(v.mode + "_evaluate", { version: v.id, hash: v.hash, ...(saved ?? { grants: ids, labels }) });
      return;
    }
    const first = grants.find((g) => ids.includes(g.id));
    if (!first) throw Error(tr("Choose at least one approved source."));
    const room = get("room");
    const old = state.versions.find((v) => v.id === get("base"));
    await api.tool("individual_propose", {
      method: readPractice(get, old?.content),
      grants: ids,
      ...(Object.keys(labels).length && { labels }),
      topic: get("topic"),
      assetId: old?.assetId,
      expectedRevision: old?.revision,
      scope: old?.scope ?? (room ? { kind: "room", id: room } : { kind: "session", id: first.recipient }),
    });
  }
  async function report(v: Version, element: HTMLElement) {
    const r = await api.tool<Report>(v.mode + "_report", { version: v.id }),
      s = r.summary;
    const peer =
      v.mode === "team" && v.companion ? state.versions.find((c) => c.id === v.companion?.version) : undefined;
    const needsCheck = peer && !peer.qualified;
    const fresh = !needsCheck && r.status === "not_evaluated" && v.status === "candidate";
    const retry =
      ["failed", "cancelled"].includes(r.status) && !r.reason && r.cases?.length && v.status === "candidate";
    const rows = (v.mode === "team" ? teamExamples : individualExamples).filter(
      (g) =>
        g.kind === v.kind &&
        !g.trained &&
        !v.grants.includes(g.id) &&
        v.readers.some((reader) => reader.id === g.recipient) &&
        g.projectId === (v.scope.kind === "project" ? v.scope.id : v.teamProject?.id) &&
        (v.mode !== "team" || team.matches(v, g)),
    );
    const resume = retry
      ? {
          grants: r.cases!.map((c) => c.grant),
          labels: Object.fromEntries(r.cases!.filter((c) => c.label).map((c) => [c.grant, c.label])),
        }
      : undefined;
    const zh = language() === "zh-CN";
    const match = (hit: boolean) => zh ? (hit ? "命中" : "未命中") : (hit ? "pass" : "miss");
    element.innerHTML = `<section class="evaluation-report">
    <strong>${tr("Offline evaluation")} · ${h(evaluationState(r.status))}</strong>
    ${needsCheck ? `<p>${tr("Evaluate the linked reviewer check first. Both changes must pass before adoption.")}</p>` : ""}${r.reason ? `<p>${h(evaluationState(r.reason))}</p>` : ""}
    ${
      s
        ? `<div class="evaluation-scores"><div><small>${tr("Baseline")}</small>${s.baseline} / ${s.cases}</div><div><small>${tr("Candidate")}</small>${s.candidate} / ${s.cases}</div><div><small>${tr("Regressions")}</small>${s.regressions}</div></div>
     <small>${zh ? `已评估 ${s.cases} / ${r.cases?.length} · 保护样本 ${s.protected}` : `${s.cases} of ${r.cases?.length} cases evaluated · ${s.protected} protected`}</small>
     ${r.sourceComparison ? `<p>${tr("Source team")} · ${r.sourceComparison.candidate} / ${r.sourceComparison.cases}${zh ? "，使用了另一组案例，两组分数不能直接比较。" : " on separate cases. Scores across the two sets are not directly comparable."}</p><small>${tr("All comparisons below use the new team’s cases. Equal attempts refers to the number of answers.")}</small>` : ""}
     ${r.comparisons?.map((x) => `<small>${h(comparisonName(x.label))} · ${x.count} / ${s.cases}</small>`).join("") ?? ""}
     ${transferComparison(v, r)}
     ${r.readers?.map((x) => `<small>${h(label(x.actor))} · ${x.baseline} → ${x.candidate}${zh ? " / " : " of "}${x.cases}</small>`).join("") ?? ""}
     <details><summary>${tr("Per-case results")}</summary>${r.results?.map((x) => `<p>${source(x.grant)} · ${match(x.baseline)} → ${match(x.candidate)}${x.selected ? ` · ${h(label(x.selected))} · ${zh ? "选择损失" : "selection loss"} ${x.loss ?? (zh ? "未知" : "unknown")}` : ""}${x.protected ? (zh ? " · 保护样本" : " · protected") : ""}${x.flagged?.length ? (zh ? " · 已指出问题 " : " · flagged ") + h(x.flagged.map(label).join(", ")) : ""} ${read(x.grant)}</p>`).join("") ?? ""}</details>`
        : ""
    }
    ${actualWork(r, v)}
    ${
      fresh
        ? `<form data-evaluate="${v.id}"><p>${tr("Select at least three separate owner messages per reader, including a protected example. Use different originals from the proposal. Decisions remain frozen for this version.")}</p>
       ${v.mode === "team" ? `<p>${tr("Use separately scored comparisons from the same members. Evaluation keeps the expected answers out of the selection process.")}</p>` : ""}
       ${transferComparison(v, r)}
       <fieldset><legend>${tr("Independent examples")}</legend>
       ${rows.map((g) => (v.mode === "individual" ? exampleChoice(g, false) : pick(g))).join("") || tr("Choose additional originals in History.")}</fieldset>
       <button class="button primary">${tr("Queue evaluation")}</button></form>`
        : ""
    }
    ${retry ? `<form data-evaluate="${v.id}" data-resume="${h(JSON.stringify(resume))}"><button class="button secondary">${tr("Resume frozen evaluation")}</button></form>` : ""}
   </section>`;
  }
  return {
    updateFields,
    prepare: () => prepare() + (settings.includes("team") ? team.prepare() : ""),
    submit,
    report,
    team,
  };
}
