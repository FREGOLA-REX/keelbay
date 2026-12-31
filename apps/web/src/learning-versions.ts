import { groupControls } from "./asset-group.js";
import { practiceTools } from "./learning-actions.js";
import { accessHistory } from "./access-history.js";
import { assetText, readLabel } from "./evaluation.js";
import { escapeHtml as h } from "./format.js";
import { language, tr, type Label } from "./locale.js";
import { isEvolvable, type Version } from "./learning-model.js";
import { appendOriginal, setVersionText } from "./original-text.js";

export const action = (op: string, label: string, value = "", primary = false) =>
  `<button type="button" data-learning="${op}" value="${h(value)}" class="button ${primary ? "primary" : "secondary"}">${h(label)}</button>`;

const kinds: Record<string, Label> = {
  decision: "Decision", fact: "Fact", preference: "Preference", note: "Personal note",
  skill: "Skill", playbook: "Playbook", team: "Team",
};
const statuses: Record<string, Label> = {
  candidate: "Candidate", current: "Current", disputed: "Disputed", rejected: "Rejected",
  retired: "Retired", withdrawn: "Withdrawn", unavailable: "Unavailable", suspended: "Adoption paused",
};
export function kindLabel(value: string) {
  const names: Record<string, [string, string]> = {
    usercard: ["User card", "用户卡"], method: ["Planning method", "协作方法"],
    lesson: ["Lesson", "经验"], pitfall: ["Pitfall", "风险"],
  };
  const term = names[value];
  return term ? term[language() === "zh-CN" ? 1 : 0] : kinds[value] ? tr(kinds[value]) : value;
}
const statusLabel = (value: string) =>
  statuses[value] ? tr(statuses[value]) : value;

export function confirmationReasonLabel(code: string, zh: boolean): string {
  const map: Record<string, [string, string]> = {
    workspace_scope: ["Workspace-wide rule requires owner confirmation", "涉及工作区全局规则，需确认后生效"],
    shared_room_scope: ["Shared multi-member room rule requires confirmation", "涉及多人房间共享规则，需确认后生效"],
    updates_existing_memory: ["Updates or overwrites an existing memory", "涉及覆写或更新已有记忆，需确认"],
    same_scope_topic_overlap: ["Topic overlaps an active memory in this scope", "与同作用域已有记忆存在主题冲突，需确认"],
    usercard_change: ["UserCard personal preference change requires confirmation", "涉及 UserCard 个人偏好变更，需确认"],
    ambiguous_revival: ["Similar to a previously withdrawn memory (anti-revival guard)", "与此前已撤回记忆相似（防复活拦截），需确认"],
  };
  const pair = map[code];
  return pair ? (zh ? pair[1] : pair[0]) : code;
}

/** Localize revalidation drift reason codes (`UX-BA-03`) without losing raw code in data attributes. */
export function revalidationReasonLabel(code: string, zh: boolean): string {
  const map: Record<string, [string, string]> = {
    real_aa_bar_activated: ["Real A/A calibration baseline activated", "真实 A/A 校准基线已激活"],
    judge_noise_degraded: ["Judge calibration noise increased", "裁判校准噪声升高"],
    causal_recurrence: ["Related issue recurred after adoption", "采纳后同类问题再次复发"],
    cross_layer_changed: ["Related team or personal policy changed", "关联的团队或个人规则已变更"],
    host_changed: ["Host or adapter changed", "运行宿主或适配器已变化"],
    model_changed: ["Model or reasoning effort changed", "模型或推理档位已变化"],
    judge_changed: ["Judge model or provider changed", "裁判模型或提供方已变化"],
    calibration_changed: ["Judge calibration manifest changed", "裁判校准清单已变化"],
    tool_contract_changed: ["Tool contract changed", "工具契约已变化"],
    rule_version_changed: ["Evaluation rule or prompt version changed", "评估规则或提示词版本已变化"],
    environment_changed: ["Execution environment drifted", "执行环境发生漂移"],
    auth_posture_changed: ["Authorization posture changed", "授权范围或权限状态已变化"],
    permission_changed: ["Permission boundary changed", "权限边界已变化"],
    never_checked: ["Never re-verified", "尚未完成复核"],
    stale_age: ["Verification window expired", "复核已超过时效窗口"],
    env_drift: ["Execution environment drifted", "执行环境发生漂移"],
    rule_changed: ["Evaluation rule changed", "评估规则已变化"],
  };
  const pair = map[code];
  return pair ? (zh ? pair[1] : pair[0]) : code.replaceAll("_", " ");
}

/** Localize cross-layer re-evaluation reason sentences (`UX-BA-03`). */
export function reevaluationReasonLabel(reason: string, zh: boolean): string {
  const actionMap: Record<string, [string, string]> = {
    adopt: ["adopted", "已采纳"],
    withdraw: ["withdrawn", "已撤回"],
    retire: ["retired", "已停用"],
    restore: ["restored", "已恢复"],
    revise: ["revised", "已修订"],
  };
  const teamMatch = /^Team policy "(.+)" changed \(([^)]+)\)$/.exec(reason);
  if (teamMatch) {
    const [, topic, act] = teamMatch;
    const actText = actionMap[act!]?.[zh ? 1 : 0] ?? act;
    return zh ? `关联团队策略「${topic}」已变更（${actText}）` : `Team policy "${topic}" changed (${actText})`;
  }
  const indMatch = /^(?:Individual|Personal)\s+(?:skill|method|policy)\s+"(.+)"\s+changed\s+\(([^)]+)\)$/i.exec(reason);
  if (indMatch) {
    const [, topic, act] = indMatch;
    const actText = actionMap[act!]?.[zh ? 1 : 0] ?? act;
    return zh ? `关联个人方法「${topic}」已变更（${actText}）` : `Personal method "${topic}" changed (${actText})`;
  }
  return revalidationReasonLabel(reason, zh);
}

function replayEvidenceHtml(v: Version, zh: boolean): string {
  const ev = v.replayEvidence;
  if (!ev) return "";
  const typeText = !ev.qualified
    ? ev.unfit
      ? (zh ? "不适用（回放拒绝）" : "Unfit")
      : ev.agreementNeeded
        ? (zh ? `待复核一致（需 ${ev.agreementNeeded}）` : `Agreement needed (${ev.agreementNeeded})`)
        : (zh ? "未达门槛" : "Not qualified")
    : ev.evidenceType === "deterministic"
      ? (zh ? "确定性通过" : "Deterministic pass")
      : ev.evidenceType === "blind_judge"
        ? (zh ? "盲评通过" : "Blind-judge pass")
        : ev.evidenceType === "mixed"
          ? (zh ? "混合验证" : "Mixed evidence")
          : (zh ? "未证实" : "Unverified");
  const calText = !ev.calibrated
    ? (zh ? "裁判未校准" : "uncalibrated")
    : ev.calibrationScope === "cross_family"
      ? (zh ? "跨家族校准" : "cross-family calibrated")
      : (zh ? "单宿主校准" : "single-host calibrated");
  const repText = ev.repeats && ev.repeats > 1 ? ` · ${ev.repeats}×` : "";
  const cost = ev.costSummary;
  const costParts: string[] = [];
  if (cost && cost.baselineMs > 0 && cost.candidateMs > 0) {
    costParts.push(`${cost.candidateMs}ms/${cost.baselineMs}ms`);
  }
  if (cost && cost.tokenRatio !== null && Number.isFinite(cost.tokenRatio)) {
    costParts.push(`${cost.tokenRatio.toFixed(2)}× tok (${cost.candidateTokens}/${cost.baselineTokens})`);
  } else if (cost && (cost.candidateTokens > 0 || cost.baselineTokens > 0)) {
    costParts.push(`${cost.candidateTokens}/${cost.baselineTokens} tok`);
  }
  if (cost && !cost.costPassed) {
    const label = cost.costStatus === "unverified_unknown_cost"
      ? (zh ? "费用未知阻断" : "unknown cost blocked")
      : (zh ? "成本超限" : "cost exceeded");
    costParts.push(cost.costReason ? `${label}: ${cost.costReason}` : label);
  }
  const costText = costParts.length ? ` · ${costParts.join(" · ")}` : "";
  const cls = ev.qualified && ev.evidenceType !== "unverified" ? "learning-impact" : "decision-warning";
  return `<div class="${cls}" data-replay-evidence="${h(ev.evidenceType)}" data-replay-qualified="${ev.qualified ? "true" : "false"}"><small>${h(typeText)} · ${ev.wins}/${ev.total} · ${h(calText)}${h(repText)}${h(costText)}</small></div>`;
}

function displayStatus(v: Version) {
  if (v.status === "current" && !v.active) return "suspended";
  return !v.supported && !["rejected", "withdrawn"].includes(v.status) ? "unavailable" : v.status;
}

// Keep a single approval snapshot. Paging and comparing never change
// selections or submit an action. Refresh replaces this entire view.
function pages(
  root: HTMLElement,
  versions: Version[],
  card: (v: Version) => HTMLElement,
  label: (id: string) => string,
  scopeName: (v: Version) => string,
  heading?: string,
) {
  const size = 12;
  const paged = versions.length > size;
  root.innerHTML = `<h3>${h(heading ?? tr("Versions"))} · ${versions.length}</h3>
    ${
      paged
        ? `<input type="search" aria-label="${tr("Search versions")}" placeholder="${tr("Search by topic, reader or status")}">
      <div class="work-row version-nav"><span role="status"></span>
      <div><button type="button" class="button secondary" data-page="-1">${language() === "zh-CN" ? tr("Previous page") : "Previous"}</button>
      <button type="button" class="button secondary" data-page="1">${tr("Next")}</button></div></div>`
        : ""
    }
    <div data-cards></div>`;
  const list = root.querySelector<HTMLElement>("[data-cards]")!;
  const search = root.querySelector<HTMLInputElement>("input[type=search]");
  const count = root.querySelector<HTMLElement>('[role="status"]');
  const buttons = root.querySelectorAll<HTMLButtonElement>("[data-page]");
  // Only cards with user interaction need to retain form state.
  const edited = new Map<string, HTMLElement>();
  const retain = (event: Event) => {
    const node = (event.target as Element).closest<HTMLElement>("article[data-version]");
    if (node) edited.set(node.dataset.version!, node);
  };
  list.addEventListener("input", retain);
  list.addEventListener("click", retain);
  const grouping = (v: Version) => isEvolvable(v) ? 4 : v.kind === "usercard" ? 0 :
    ["decision", "pitfall"].includes(v.kind) ? 1 : v.kind === "method" ? 3 : 2;
  const priority = (v: Version) => {
    const status = displayStatus(v);
    return ["candidate", "disputed"].includes(status) ? 0
      : ["current", "suspended"].includes(status) ? 1 : 2;
  };
  const ordered = (items: Version[]) => items.slice().sort((a, b) =>
    priority(a) - priority(b) || grouping(a) - grouping(b));
  let offset = 0,
    rows = ordered(versions);
  function render() {
    list.replaceChildren();
    if (count)
      count.textContent = rows.length
        ? `${offset + 1}–${Math.min(rows.length, offset + size)}${language() === "zh-CN" ? " / " : " of "}${rows.length}`
        : language() === "zh-CN" ? "0 个结果" : "0 results";
    for (const button of buttons) {
      button.hidden = rows.length <= size;
      button.disabled = button.dataset.page === "-1" ? offset === 0 : offset + size >= rows.length;
    }
    if (!rows.length)
      list.innerHTML = `<p class="work-empty">${versions.length ? tr("No matching versions.") : tr("New proposals stay private until you adopt them.")}</p>`;
    const groups = language() === "zh-CN"
      ? ["用户卡","置顶决定与风险","事实与经验","协作方法","个体与团队"]
      : ["User card","Pinned decisions and risks","Facts and lessons","Planning methods","Individual and team"];
    let prior = -1;
    for (const v of rows.slice(offset, offset + size)) {
      const group = grouping(v);
      if (group !== prior) {
        const label = document.createElement("h4");
        label.textContent = groups[group]!;
        list.append(label);
        prior = group;
      }
      const existing = edited.get(v.id);
      if (existing) list.append(existing);
      else list.append(card(v));
    }
  }
  if (search) {
    const index = versions.map((v) =>
      [v.topic, v.kind, kindLabel(v.kind), displayStatus(v), statusLabel(displayStatus(v)), v.scope.kind, ...v.readers.map((r) => label(r.id)), scopeName(v)].join(" ").toLowerCase(),
    );
    search.oninput = () => {
      const words = search.value.toLowerCase().trim().split(/\s+/);
      rows = ordered(versions.filter((_, i) => words.every((word) => index[i]!.includes(word))));
      offset = 0;
      render();
    };
    for (const b of buttons)
      b.onclick = () => {
        offset += Number(b.dataset.page) * size;
        render();
        if (b.disabled) search.focus({ preventScroll: true });
        search.scrollIntoView({ block: "nearest" });
      };
  }
  render();
  return (id: string) => {
    const target = versions.find((v) => v.id === id);
    if (!target) return;
    if (!rows.includes(target) && search) {
      search.value = "";
      rows = ordered(versions);
    }
    const selector = '[data-version="' + CSS.escape(id) + '"]';
    if (!list.querySelector(selector)) {
      offset = Math.floor(rows.indexOf(target) / size) * size;
      render();
    }
    const other = list.querySelector<HTMLElement>(selector)!;
    other.tabIndex = -1;
    other.focus({ preventScroll: true });
    other.scrollIntoView({ block: "start" });
  };
}
export function bindVersions(
  root: HTMLElement,
  versions: Map<string, Version>,
  source: (id: string) => string,
  label: (id: string) => string,
  launch: (version: Version) => string,
  filter?: (v: Version) => boolean,
  heading?: string,
) {
  const items = Array.from(versions.values()).filter((v) => !filter || filter(v));
  const scopeName = (v: Version) =>
    v.scope.kind === "session"
      ? tr("Private")
      : v.scope.id
        ? label(v.scope.id) + (v.teamProject ? " · " + label(v.teamProject.id) : "")
        : tr("Workspace");
  const pairedAssets = new Set(
    items.filter((v) => v.status === "current" && v.companion).map((v) => v.assetId),
  );
  const qualification = (ok: boolean) =>
    language() === "zh-CN" ? tr(ok ? "Passed" : "Not qualified") : ok ? "passed" : "not qualified";
  const undo = (versions: Version[]) => language() === "zh-CN"
    ? versions.map(v => `${h(kindLabel(v.kind))}${v.baseline ? "恢复至上一版" : "将不再有生效版本"}`).join("，") + "。"
    : `Undo restores ${versions.map(v => (v.baseline ? "the prior " : "no active ") + h(v.kind)).join(" and ")}.`;
  const card = (v: Version) => {
    const current = v.active;
    const available = v.supported && !!v.content;
    const status = displayStatus(v);
    const peer = v.companion && versions.get(v.companion.version);
    const paired = !!v.companion;
    const overlaps = (v.overlaps ?? []).flatMap((id) => {
      const other = versions.get(id);
      return other?.active ? [action("linked", tr("Compare") + " · " + scopeName(other), id)] : [];
    });
    const linked = paired && v.mode === "individual";
    const locked = !paired && pairedAssets.has(v.assetId);
    const canAdopt = !locked && !v.conflict && !peer?.conflict && (v.jointQualified ?? v.qualified);
    const awaitingSource = available && v.status === "candidate" && v.partialQuote && !v.qualified;
    const actionText = (one: Label, two: Label) => tr(paired ? two : one);
    const actions = linked
      ? ""
      : [
          ...(available && v.status === "candidate"
            ? [
                ...(canAdopt ? [action("adopt", actionText("Adopt", "Adopt both versions"), v.id, true)] : []),
                ...(awaitingSource && !locked && !v.conflict ? ['<span data-after-review></span>'] : []),
                action("reject", actionText("Reject", "Reject both"), v.id),
              ]
            : []),
          ...(current && v.mode === "memory" && v.scope.kind === "session"
            ? [action("share", tr("Prepare room copy"), v.id)]
            : []),
          ...(current ? [action("dispute", actionText("Dispute", "Dispute both"), v.id)] : []),
          ...(v.atomic && v.status==="current"
            ? [action("undo", language()==="zh-CN"?"收回整组":"Undo adoption set",v.id)]
            : (v.kind === "skill" || v.kind === "playbook" || (v.kind === "method" && !!v.study)) && v.status === "current"
            ? [action("undo",language()==="zh-CN"?"收回本次修订":"Undo this revision",v.id)]
            : v.mode === "team" && v.status === "current"
            ? [action("undo", actionText("Undo team adoption", "Undo joint adoption"), v.id)]
            : []),
          ...((v.status === "retired" || (v.mode === "memory" && v.status === "disputed")) && available && canAdopt
            ? [action("rollback", actionText("Restore version", "Restore both versions"), v.id)]
            : []),
          ...(!(v.mode === "memory" && v.status === "candidate" && available && !paired) && !["withdrawn", "rejected"].includes(v.status)
            ? [
                action(
                  "withdraw",
                  v.mode === "memory" && v.status === "current" && v.admission === "auto"
                    ? language() === "zh-CN"
                      ? "一键遗忘"
                      : "Forget"
                    : actionText("Withdraw", "Withdraw both"),
                  v.id,
                ),
              ]
            : []),
          ...(available && v.mode === "memory" && v.status === "candidate" && !paired
            ? [`<details><summary>${language() === "zh-CN" ? "更多操作" : "More actions"}</summary>${action("withdraw", tr("Withdraw"), v.id)}</details>`] : []),
        ].join("");
    const joint = peer
      ? `<section class="learning-item"><strong>${tr("Joint change")} · ${h(kindLabel(peer.kind))} · <span data-peer-topic></span></strong>
      ${
        linked
          ? `<p>${tr("Evaluate this check here. Use the linked team to adopt, restore or withdraw both versions together.")}</p>`
          : `<p class="context-copy" data-peer-content></p>
      <small>${tr("Reviewer check")} · ${qualification(peer.qualified)} · ${tr("Team")} · ${qualification(v.qualified)}</small>
      ${v.status === "current" ? `<small>${undo([v, peer])}</small>` : ""}`
      }
      ${action("linked", (language() === "zh-CN" ? "查看关联" : "View linked ") + kindLabel(peer.kind), peer.id)}</section>`
      : "";
    const zh = language() === "zh-CN";
    const jointPartnerId = typeof v.jointWith === "string" ? v.jointWith : v.jointWith?.partnerVersion;
    const jointPeer = !peer && jointPartnerId ? versions.get(jointPartnerId) : undefined;
    const jointWithCard = jointPeer
      ? `<section class="learning-item" data-joint-with="${h(jointPeer.id)}"><strong>${zh ? "双层联合提案" : "Joint two-layer proposal"} · ${h(kindLabel(jointPeer.kind))} · ${h(jointPeer.topic ?? jointPeer.id)}</strong>
      <small>${zh ? "关联角色：" : "Paired layer: "}${h(typeof v.jointWith === "object" && v.jointWith?.partnerMode ? v.jointWith.partnerMode : jointPeer.mode)} · ${h(statusLabel(displayStatus(jointPeer)))} · ${qualification(jointPeer.qualified)}</small>
      ${action("linked", (zh ? "查看配对" : "View paired ") + kindLabel(jointPeer.kind), jointPeer.id)}</section>`
      : "";
    const autoBadge =
      v.mode === "memory" && v.status === "current" && v.admission === "auto"
        ? ` <span class="work-tag" data-admission="auto">${zh ? "自动生效" : "Auto-active"}</span>`
        : "";
    const riskGate =
      v.mode === "memory" && v.status === "candidate" && v.confirmationReason
        ? `<div class="decision-warning" role="note" data-confirmation-reason="${h(v.confirmationReason)}"><strong>${zh ? "高风险拦截 · 待确认" : "High-risk · Needs confirmation"}</strong> · ${h(confirmationReasonLabel(v.confirmationReason, zh))}</div>`
        : "";
    const reevalBox = v.needsReevaluation
      ? `<div class="decision-warning" role="note" data-needs-reeval data-reason-code="${h(v.needsReevaluation.reason)}"><strong>${zh ? "跨层重评提示" : "Cross-layer re-evaluation"}</strong> · ${h(reevaluationReasonLabel(v.needsReevaluation.reason, zh))}</div>`
      : "";
    const revalBox = v.needsRevalidation?.needed
      ? `<div class="decision-warning" role="note" data-needs-revalidation data-revalidation-codes="${h(v.needsRevalidation.reasons.join(","))}"><strong>${zh ? "准入复核提示" : "Revalidation needed"}</strong> · ${h(v.needsRevalidation.reasons.map((r) => revalidationReasonLabel(r, zh)).join(zh ? "；" : "; "))}</div>`
      : "";
    const snapshotLine = v.admissionSnapshot
      ? `<details class="tech-details" data-admission-snapshot><summary>${zh ? "技术详情 · 采用准入记录" : "Technical details · Adoption record"}</summary><small>${h(v.admissionSnapshot.evidenceType)} · ${h(v.admissionSnapshot.calibrationScope)} · ${zh ? "实测对照" : "baseline checks"} ${v.admissionSnapshot.realAaCountAtAdopt} · ${zh ? "评审波动" : "judge variance"} ${v.admissionSnapshot.effectiveNoiseAtAdopt.toFixed(3)}</small></details>`
      : "";
    const node = document.createElement("article");
    node.className = "work-step";
    node.dataset.version = v.id;
    node.innerHTML = `<div class="work-row"><strong data-version-topic></strong>
       <span><span class="work-tag" data-state="${status}">${h(statusLabel(status))}</span>${autoBadge}</span></div>
       <small>${h(kindLabel(v.kind))} · ${h(scopeName(v))} · ${h(v.readers.map((r) => label(r.id)).join(", "))}</small>
       ${v.inheritedReaders?.length ? `<small class="learning-impact" data-inherited-readers>${zh ? "同范围自动继承生效会话：" : "Also inherits to compatible sessions: "}${h(v.inheritedReaders.map((id) => label(id)).join(", "))}</small>` : ""}
       ${riskGate}
       ${reevalBox}
       ${revalBox}
       ${replayEvidenceHtml(v, zh)}
       ${available && v.partialQuote ? `<div class="decision-warning" role="note"><strong>${tr("Excerpt · middle omitted")}</strong>
       ${tr("Check the original for conditions and exceptions.")}${awaitingSource ? ` <span data-read-prompt>${tr("Open all pages before adopting.")}</span>` : ""}</div>` : ""}
       ${available ? `<p class="context-copy" data-version-content></p>` : ""}
       ${available && v.transferFrom ? `<div class="learning-item">${action("linked", tr("View source team"), v.transferFrom)}</div>` : ""}
       ${joint}
       ${jointWithCard}
       ${
         overlaps.length
           ? `<section class="learning-overlap" role="note">
         <strong>${tr("Same topic in another scope")}</strong>
         <p>${tr("These memories differ. Check which requirements apply to this reader and task.")}</p>
         <div class="work-row">${overlaps.join("")}</div></section>`
           : ""
       }
       ${v.conflict ? `<p>${tr("A current or suspended version already covers this audience. Revise it or withdraw it before adopting a replacement.")}</p>` : ""}
       ${groupControls(v,versions,label)}
       ${practiceTools(v)}
       ${available && v.mode !== "memory" && !v.study &&
         (v.mode !== "individual" || !!JSON.parse(v.content!).verifier) ? `<div class="work-row">${action("report", v.qualified ? tr("View evaluation") : tr("Evaluate and review"), v.id)}</div><div class="evaluation-panel"></div>` : ""}
       ${current && v.mode === "team" ? launch(v) : ""}
       <details ${awaitingSource ? "open" : ""}><summary>${tr("Sources and version")}</summary><small>SHA-256 · ${h(v.hash)}</small>
       ${snapshotLine}
       ${v.grants.map((g) => `<section class="learning-item">${source(g)} ${v.trainingLabels?.[g] ? (" · " + tr(v.trainingLabels[g].expected === "pass" ? "Valid" : "Should be flagged")) : ""} ${available ? action("source", readLabel(), g) : ""}</section>`).join("")}
       </details>
       ${accessHistory("version",v.id)}
       ${actions ? `<label class="decision-note"><input aria-label="${tr("Decision note")}" name="reason" maxlength="480" placeholder="${tr("Reason or evidence")}"></label><div class="work-row">${actions}</div>` : ""}`;
    setVersionText(node, v.topic ?? tr("Protected version"), available ? assetText(v, label) : undefined);
    if (available && v.mode === "team") {
      const copy = node.querySelector<HTMLElement>("[data-version-content]")!;
      copy.classList.add("policy-text");
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "text-button";
      const expand = (open: boolean) => {
        copy.classList.toggle("expanded", open);
        toggle.setAttribute("aria-expanded", String(open));
        toggle.textContent = open ? zh ? "收起策略" : "Collapse policy" : zh ? "查看完整策略" : "Show full policy";
      };
      toggle.onclick = () => expand(!copy.classList.contains("expanded"));
      expand(false);
      copy.after(toggle);
      const observer = new ResizeObserver(() => {
        toggle.hidden = !copy.classList.contains("expanded") && copy.scrollHeight <= copy.clientHeight;
      });
      observer.observe(copy);
    }
    if (peer) {
      appendOriginal(node.querySelector("[data-peer-topic]")!, peer.topic ?? tr("Unavailable"));
      const linkedBody = node.querySelector("[data-peer-content]");
      if (linkedBody) appendOriginal(linkedBody, peer.content ? assetText(peer, label) : tr("Check unavailable"));
    }
    return node;
  };
  return pages(root, items, card, label, scopeName, heading);
}
