import { type Policy, describeContract, conditions, configureEditor, editor, readPolicy, modeName } from "./team-contract.js";
import { bi, language, tr } from "./locale.js";
import type { Grant } from "./context-model.js";
import type { ExampleGrant } from "./evaluation.js";
import type { Version } from "./learning-model.js";
import { api } from "./api.js";
import { escapeHtml as h } from "./format.js";
import { loadMaterials, materialBindings, materialPicker, materialSummary, type Material } from "./team-inputs.js";
import { ui, session } from "./state.js";

type Preview = {
  roomId: string;
  preview: string;
  materials?: Material[];
  methods?: {version:string; content:string}[];
  contract?: Policy["contracts"][number];
  withholdRecommendation?: boolean;
  requireCandidateReview?: boolean;
  objective: string;
  autoDispatch: boolean;
  steps: { id: string; assignee: string; title: string; approveResult?: true }[];
};
const policy = (v: Version): Policy => JSON.parse(v.content!);
const option = (value: string, title: string) => `<option value="${h(value)}">${h(title)}</option>`;
export function teamText(v: Version, label: (id: string) => string) {
  const { members, contracts } = policy(v);
  const zh = language() === "zh-CN";
  return [
    ...(v.transferFrom
      ? [
          v.localMatches === 1
            ? tr("The new team’s examples also support this rule independently.")
            : v.localMatches
              ? zh ? `本地样本支持 ${v.localMatches} 条规则。迁移效果以独立对照为准。` : `Local evidence fits ${v.localMatches} rules. Check the independent comparison for transfer results.`
              : tr("Based on an earlier adaptation."),
        ]
      : []),
    (zh?"执行成员":"Members") + " · " + members.map(label).join(", "),
    tr("Reviewer") + " · " + label(v.readers[0].id),
    ...(v.companion ? [tr("Exclude flagged answers from recommendations. If all are flagged, recommend none.")] : []),
    ...contracts.map(c=>describeContract(c,label)),
    contracts.some(c=>c.duties.some(d=>d.originals||d.decisions?.length))
      ? (zh?"条件未匹配时须重新确认分工。":"An unmatched request needs explicit assignments.")
      : tr("Otherwise use the most frequent answer. Break ties in the listed order."),
  ].join("\n");
}

export function teamForms(
  grants: ExampleGrant[],
  versions: Version[],
  label: (id: string) => string,
  pick: (g: ExampleGrant) => string,
  allLearningGrants: Grant[] = [],
  sourceLabel?: (id: string) => string,
) {
  const rooms = (ui.model?.rooms ?? [])
    .map((room) => ({ ...room, members: room.members.filter((id) => session(id)?.enabled && session(id)?.writable) }))
    .filter((r) => r.members.length >= 3);
  const existing = versions.filter(
    (v) =>
      v.mode === "team" &&
      !!v.content &&
      v.status === "current" &&
      rooms.some(
        (r) => r.id === v.scope.id && [...policy(v).members, v.readers[0].id].every((id) => r.members.includes(id)),
      ),
  );
  const references = versions.filter((v) => v.mode === "team" && v.status === "current" && v.content && v.transferable);
  const from = (id?: string) => references.find((v) => "adapt:" + v.id === id);
  function matches(v: Version, g: ExampleGrant) {
    const authors = policy(v).members;
    return g.members?.length === authors.length && authors.every((id) => g.members!.includes(id));
  }
  function prepare() {
    return `<details data-teams><summary>${tr("Learn from team reviews")}</summary>
      <p>${language()==="zh-CN" ? "先选择已授权的成员与适用条件，再用独立案例验证分工。任务文字不会自动改变分工。" : "Choose authorized members and explicit conditions. Verify assignments using independent cases. Goal wording cannot change who is assigned."}</p>
      ${
        rooms.length
          ? `<form data-team>
        ${existing.length || references.length ? `<label>${tr("Version")}<select name="base">${option("", tr("New proposal"))}${existing.map((v) => option(v.id, tr("Revise") + " · " + v.topic + " · " + label(v.scope.id!))).join("")}${references.map((v) => option("adapt:" + v.id, tr("Adapt") + " · " + v.topic + " · " + label(v.scope.id!))).join("")}</select></label><p data-adaptation hidden></p>` : ""}
        <label>${tr("Room")}<select name="room">${rooms.map((r) => option(r.id, r.name)).join("")}</select></label>
        <label>${tr("Topic")}<input required maxlength="100" name="topic" placeholder="${tr("Refund")}"></label>
        ${editor()}
        <div data-check-choice></div>
        <fieldset data-evidence></fieldset>
        <button class="button primary">${tr("Suggest an improvement")}</button>
      </form>`
          : `<p>${tr("Independent comparison requires at least three writable members in a room.")}</p>`
      }
    </details>`;
  }
  function update(form: HTMLFormElement, change: string) {
    const field = (name: string) => form.elements.namedItem(name) as HTMLSelectElement;
    const base = existing.find((v) => v.id === field("base")?.value);
    const origin = from(field("base")?.value);
    if (change === "base") {
      const summary = form.querySelector<HTMLElement>("[data-adaptation]");
      if (summary) {
        summary.hidden = !origin;
        const clauses = origin && policy(origin).contracts.map(conditions).join("”, “");
        summary.textContent = !origin ? "" : language() === "zh-CN"
          ? `用新团队的样本验证“${clauses}”。原团队的排序和权限仍留在原房间。`
          : `Test “${clauses}” on the new team’s examples. Previous rankings and permissions stay in the original room.`;
      }
      if (origin) field("room").value = rooms.find((r) => r.id !== origin.scope.id)?.id ?? rooms[0]!.id;
      field("topic").toggleAttribute("readonly", !!origin);
      if (base) field("room").value = base.scope.id!;
      field("room").disabled = !!base;
      field("topic").value = origin?.topic ?? base?.topic ?? "";
    }
    const room = rooms.find((r) => r.id === field("room").value);
    const members = room?.members ?? [];
    if(change!=="reviewCheck") configureEditor(form,members,label,base?.content);
    const checks = versions.filter(
      (v) =>
        v.mode === "individual" &&
        v.status === "candidate" &&
        !v.companion &&
        v.supported &&
        v.scope.kind === "room" &&
        v.scope.id === room?.id &&
        v.readers.some((r) => members.includes(r.id)) &&
        (!base?.companion || base.companion.assetId === v.assetId),
    );
    const paired = base?.companion ?? origin?.companion;
    if (change !== "reviewCheck")
      form.querySelector("[data-check-choice]")!.innerHTML =
        checks.length || paired
          ? `<label>${tr("Compare with a proposed check")}<select name="reviewCheck" ${paired ? "required" : ""}>${option("", paired ? tr("Choose a new check") : tr("Evaluate independently"))}${checks.map((c) => option(c.id, c.topic + " · " + c.readers.map((r) => label(r.id)).join(", "))).join("")}</select></label>
         <small>${tr("Linked changes are tested separately and together. Adopt or undo them as a pair.")}</small>`
          : "";
    const selected = checks.find((c) => c.id === field("reviewCheck")?.value);
    const choices = grants.filter(
      (g) =>
        (!base || g.projectId === base.teamProject?.id) &&
        members.includes(g.recipient) &&
        g.members?.every((id) => members.includes(id)) &&
        (!base || (g.recipient === base.readers[0].id && matches(base, g))) &&
        (!selected || selected.readers.some((r) => r.id === g.recipient)),
    );
    form.querySelector("[data-evidence]")!.innerHTML =
      `<legend>${tr("Learning examples")}</legend><p>${tr("Use two missed cases and a successful comparison for the same reader. Keep separate examples for evaluation.")}</p>` +
      (choices.map(pick).join("") || tr("Allow the intended reader to learn from independent comparisons in History."));
  }
  async function propose(form: HTMLFormElement) {
    const data = new FormData(form);
    const get = (key: string) => String(data.get(key) ?? "").trim();
    const origin = from(get("base"));
    const base = existing.find((v) => v.id === get("base"));
    const ids = data.getAll("grants").map(String);
    if (ids.length < 3) throw Error(tr("Choose at least three independent comparisons."));
    if (new Set(grants.filter((g) => ids.includes(g.id)).map((g) => g.recipient)).size !== 1)
      throw Error(tr("Choose examples approved for the same reader."));
    const check = versions.find((v) => v.id === get("reviewCheck"));
    const inPlace =
      origin &&
      origin.scope.id === get("room") &&
      grants.find((g) => g.id === ids[0])?.recipient === origin.readers[0].id;
    const prior = inPlace ? origin : base;
    const row=grants.find(g=>g.id===ids[0])!;
    if(!row.members)throw Error(tr("Choose examples approved for the same reader."));
    await api.tool("team_propose", {
      policy:readPolicy(data,row.members,row.recipient),
      transferFrom: origin
        ? { assetId: origin.assetId, version: origin.id, hash: origin.hash, expectedRevision: origin.revision }
        : undefined,
      reviewCheck: check
        ? { assetId: check.assetId, version: check.id, hash: check.hash, expectedRevision: check.revision }
        : undefined,
      topic: get("topic"),
      grants: ids,
      assetId: prior?.assetId,
      expectedRevision: prior?.revision,
      scope: { kind: "room", id: base?.scope.id ?? get("room") },
    });
  }
  function launch(v: Version) {
    const codex = [...policy(v).members, v.readers[0].id].filter(
      (id) => ui.snapshot?.sessions.find((s) => s.id === id)?.adapterId === "codex-native",
    );
    return `<details><summary>${tr("Use this team")}</summary><form data-launch="${h(v.id)}">
   <label>${tr("Goal")}<textarea required name="objective" maxlength="4096" placeholder="${tr("Include the topic")} · ${h(v.topic!)}"></textarea></label>
   <label>${language()==="zh-CN"?"本次任务条件":"Conditions for this assignment"}<select name="situation">
      ${option("",language()==="zh-CN"?"常规独立比较":"Standard independent comparison")}
      ${policy(v).contracts.map((c,i)=>option(String(i),conditions(c)+" · "+modeName(c.mode))).join("")}
   </select></label>
   ${
     policy(v).contracts.some((c) => c.review === "blind")
       ? (() => {
           const reviewerId = v.readers[0]?.id;
           const roomId = v.scope.kind === "room" ? v.scope.id : undefined;
           const eligible = allLearningGrants.filter(
             (g) =>
               g.allowLearning &&
               g.state === "active" &&
               (!reviewerId || g.recipient === reviewerId) &&
               (!roomId || g.sources.includes(roomId)),
           );
           const choices = eligible.length
             ? eligible
             : allLearningGrants.filter((g) => g.allowLearning && g.state === "active" && (!reviewerId || g.recipient === reviewerId));
           return `<label>${language() === "zh-CN" ? "盲审首稿任务编号" : "Sealed draft job"}<input name="blindDraftId" placeholder="${h(bi("Job ID from sealed draft", "封存首稿后自动填入任务编号"))}"></label>
           <details class="blind-seal-wizard" data-blind-wizard="${h(v.id)}">
             <summary>${h(bi("Seal independent first draft", "封存独立盲审首稿"))}</summary>
             <p>${h(bi(
               "Generate an isolated first answer from the reviewer before seeing any candidate replies, then bind its sealed job ID here.",
               "在复核人看到任何候选回答前，先隔离生成并封存独立首稿，再自动回填任务编号。",
             ))}</p>
             ${
               choices.length
                 ? `<label>${h(bi("Authorized room original", "已授权的房间原件"))}<select data-blind-grant>${choices
                     .map((g) => option(g.id, sourceLabel ? `${g.objective} · ${label(g.recipient)}` : g.objective))
                     .join("")}</select></label>`
                 : `<p>${h(bi(
                     "Authorize one owner message from this room for learning in History first to seal a blind draft.",
                     "请先在「历史」中将本房间的一条本人消息授予该复核人学习权限，再封存盲审首稿。",
                   ))}</p>`
             }
             <div class="work-row">
               ${choices.length ? `<button type="button" class="button secondary" data-blind-action="preview" value="${h(v.id)}">${h(bi("Preview & seal draft", "预览并封存首稿"))}</button>` : ""}
               <button type="button" class="button secondary" data-blind-action="inspect" value="${h(v.id)}">${h(bi("Inspect sealed draft", "查看已封存首稿"))}</button>
             </div>
             <div data-blind-output></div>
           </details>`;
         })()
       : ""
   }
   ${materialPicker()}
   <label><input type="checkbox" name="requireCandidateReview"> ${tr("Require a decision and reason for each answer")}</label>
   <label><input type="checkbox" name="withholdRecommendation"> ${tr("Hide the recommendation from the reviewer for this assignment")}</label>
   ${codex.map((id) => `<label><input type="checkbox" name="approve" value="${h(id)}"> ${language() === "zh-CN" ? `允许 ${h(label(id))} 无须在 Codex 中再次确认即可提交本次结果` : `Allow ${h(label(id))} to submit this result without a Codex prompt`}</label>`).join("")}
   <button class="button secondary">${tr("Preview assignments")}</button>
   <div data-preview></div></form></details>`;
  }
  function instructions(step: Preview["steps"][number], reviewer: boolean, paired: boolean) {
    if (language() !== "zh-CN") return `<small>${h(step.title)}</small>`;
    const description = reviewer
      ? tr(paired ? "Run the linked check before reviewing" : "Check each answer and explain your decision")
      : tr("Independent answer");
    return `<small>${description}</small>
      <details data-instructions><summary>${tr("Instructions as sent")}</summary><small>${h(step.title)}</small></details>`;
  }
  async function start(form: HTMLFormElement, action?: string) {
    const version = versions.find(v => v.id === form.dataset.launch)!;
    if (action === "materials") {
      await loadMaterials(form, version.scope.id!, [...policy(version).members, version.readers[0]!.id]);
      return;
    }
    const data = new FormData(form);
    const choice=data.get("situation");
    const contract=choice ? policy(version).contracts[Number(choice)] : undefined;
    const input = {
      version: form.dataset.launch,
      facts:contract?.when ?? {},
      blindDraftId: String(data.get("blindDraftId")??"").trim()||undefined,
      inputs: materialBindings(form),
      ...(data.has("requireCandidateReview") ? { requireCandidateReview: true } : {}),
      ...(data.has("withholdRecommendation") ? { withholdRecommendation: true } : {}),
      objective: String(data.get("objective") ?? "").trim(),
      autoDispatch: true,
      approveResults: data.getAll("approve"),
    };
    const panel = form.querySelector<HTMLElement>("[data-preview]")!;
    if (action === "confirm" && panel.dataset.stamp) {
      const r = await api.tool<{ workId: string }>("team_start", {
        ...input,
        preview: panel.dataset.stamp,
        idempotencyKey: panel.dataset.key,
      });
      return { workId: r.workId, roomId: panel.dataset.room! };
    }
    const p = await api.tool<Preview>("team_preview", input);
    if (!form.isConnected) return;
    if (!!p.requireCandidateReview !== data.has("requireCandidateReview"))
      throw Error(tr("Preview assignments again to confirm the review requirements."));
    if (!!p.withholdRecommendation !== data.has("withholdRecommendation"))
      throw Error(tr("Preview assignments again to confirm how the recommendation is shared."));
    panel.dataset.stamp = p.preview;
    panel.dataset.room = p.roomId;
    panel.dataset.key = crypto.randomUUID();
    panel.innerHTML = `<section class="evaluation-report">
     <strong>${h(label(p.roomId))} · ${tr("Local work")}</strong>
     ${version.companion ? `<small>${tr("Apply the linked reviewer check to every answer before recommending one.")}</small>` : ""}<p>${h(p.objective)}</p>
     <div data-review-mode>
       ${p.requireCandidateReview ? `<strong>${tr("The reviewer must assess each answer before selecting one or declining all.")}</strong>` : ""}
       <strong>${tr(p.withholdRecommendation ? "Recommendation hidden from reviewer" : "Recommendation shared with reviewer")}</strong>
       <small class="context-copy">${p.contract ? h(describeContract(p.contract,label))
         : tr("No routing condition matched. Eligible answers go to a vote, with ties decided in the listed order.")}</small>
       ${p.withholdRecommendation ? `<small>${tr("The reviewer still receives the originals and any linked checks. You can compare the rule with their choice after submission.")}</small>` : ""}
     </div>
     ${p.methods?.map(m=>`<details><summary>${language()==="zh-CN"?"协作方法":"Planning method"} · ${h(m.version)}</summary>
       <p class="context-copy">${h(m.content)}</p></details>`).join("") ?? ""}
     ${materialSummary(form, p.materials)}
     ${p.steps.map((s) => `<div class="learning-item"><strong>${h(label(s.assignee))}</strong>${instructions(s, s.assignee === version.readers[0].id, !!version.companion)}${s.approveResult ? `<p>${tr("Automatic result submission approved")}</p>` : ""}</div>`).join("")}
     <p>${language()==="zh-CN"?"确认后按以上计划派活，最终验收由你负责。":"Confirm to start this plan. You retain final acceptance."}</p>
     <button class="button primary" name="confirm">${tr("Confirm and start")}</button></section>`;
    panel.scrollIntoView({ block: "nearest" });
  }
  return { matches, prepare, update, propose, launch, start };
}
