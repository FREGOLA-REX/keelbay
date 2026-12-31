import { canLeadWithResult, revisionChanges, reviseSection, submissionLabel } from "./work-revisions.js";
import { usagePanel, bindUsage } from "./native-usage.js";
import { bindQuestion, workQuestions } from "./work-question.js";
import { humanizeDeliverableName, humanizeResourceRef, inlineBody, isStepOutput } from "@keelbay/core";
import { appendOriginal } from "./original-text.js";
import { fileActions, originalRequirements } from "./work-files.js";
import { language, tr } from "./locale.js";
import { bindCorrections, correctionForm, correctionLink } from "./work-corrections.js";
import { bindRecovery, recoveryForm } from "./work-recovery.js";
import { outcome } from "./work-review.js";
import { assignee, button, decisionAuthor, memberName, outputName } from "./work-controls.js";
import { progressLabel, stepCount, workProgressLabel } from "./work-progress.js";
import type { BlockedStepSummary } from "@keelbay/core";
import { warning } from "./acceptance.js";
import { explainInputs, outputNavigation, reviewPurpose } from "./work-bindings.js";
import { workAction } from "./work-overview.js";
import { reasonLabels, reasonShort } from "./state.js";
import { escapeHtml as html, richText } from "./format.js";
import type { Evidence, Step, TeamOutcome, Work } from "./work-model.js";

function missingResult(outcome?: string) {
  if (outcome === "approval_required") return tr("Codex could not ask for approval in this turn.");
  if (outcome === "connection_lost") return tr("Keelbay lost the connection. The native session may still be working.");
  if (outcome === "authentication_required") return tr("The host requested sign-in. Check the account in the native app.");
  if (outcome === "max_tokens") return tr("The host reached its output limit. Review how much this step needs to return.");
  if (outcome === "max_turn_requests") return tr("The host reached its request limit for this turn. Review the scope of this step.");
  if (outcome === "refusal") return tr("The host declined this request. Check the reason in the native app.");
  if (outcome === "cancelled") return tr("The host reported that this turn was cancelled.");
  if (outcome === "failed") return tr("The native turn failed before it submitted a result.");
  return tr("The turn ended without submitting a result.");
}

const tag = (state: string, scope: "step" | "work" = "step") =>
  `<span class="work-tag" data-state="${html(state)}">${html(scope === "work" ? workProgressLabel(state) : progressLabel(state))}</span>`;

function blockerReason(code: string) {
  if (code === "uncertain_submission") return tr("Turn did not submit; check the original session");
  if (code === "release_approval_required") return tr("Approval required before starting this step");
  if (code === "verification_failed") return tr("Checks or independent verification did not pass");
  if (code === "input_changed") return tr("Inputs or access changed; recheck required");
  if (code === "permission_changed") return tr("Member permissions or session binding changed");
  if (code === "attempt_limit_reached") return tr("Room limit or attempt limit reached");
  if (code === "authentication_required") return tr("Host sign-in required; check the native session");
  if (code === "approval_required") return tr("Host approval required; check the native session");
  if (code === "connection_lost") return tr("Connection lost; check the original session");
  if (code === "awaiting_submission") return tr("Turn ended without submitting a result; check the original session");
  if (code === "review_incomplete") return tr("Review needs additional evidence");
  if (code === "changes_requested") return tr("Changes requested by review");
  return progressLabel(code);
}

function blockerBanner(b: BlockedStepSummary, w: Work, step?: Step) {
  const actions: string[] = [];
  if (b.availableActions.includes("check_host"))
    actions.push(button("check-session", tr("Check original session"), false, b.assignee));
  if (b.availableActions.includes("resolve_access"))
    actions.push(button("access", tr("Review access")));
  if (b.availableActions.includes("takeover") && w.owner !== "user")
    actions.push(button("takeover", tr("Take over")));
  if (step?.release && b.code === "release_approval_required" && !actions.length) return "";
  const missing = !!step && b.code === "awaiting_submission";
  const title = missing && b.title === w.objective ? "" : " · " + html(b.title);
  const hint = missing && b.availableActions.includes("retry_with_note")
    ? language() === "zh-CN"
      ? "先查看原会话中是否有待确认的问题。如需补充要求，请在下方“决定说明”中填写后再重做此步骤。"
      : "Check the original session for questions. Add any clarification to the decision note below before retrying this step."
    : "";
  return `<section class="decision-warning work-blocked-step" data-blocked-step="${html(b.stepId)}" data-blocker-code="${html(b.code)}">
    <strong>${tr("Needs attention")}${title}</strong>
    ${missing ? "" : `<small>${html(memberName(b.assignee))}</small>`}
    <p>${html(missing && hint ? missingResult(step?.attempt?.turnEnded?.outcome) : blockerReason(b.code))}</p>
    ${hint ? `<p>${hint}</p>` : ""}
    ${actions.length ? `<div class="work-row">${actions.join("")}</div>` : ""}
  </section>`;
}

function coordinatorOfflineBanner(w: Work) {
  const status = w.coordinatorStatus;
  if (!status || status.available || w.userDecision !== "takeover") return "";
  const zh = language() === "zh-CN";
  const reasonMap: Record<string, [string, string]> = {
    offline: ["offline", "离线"],
    disabled: ["receiving off or archived", "已关闭通信或归档"],
    left_room: ["left the room", "已退出房间"],
    grant_revoked: ["delegation revoked", "委派权限已撤销"],
    attached: ["busy in another app", "正被其他应用占用"],
    failed: ["delivery failed", "投递失败"],
  };
  const pair = status.reason ? reasonMap[status.reason] : undefined;
  const reasonText = pair ? (zh ? pair[1] : pair[0]) : (status.reason ?? (zh ? "离线" : "offline"));
  const who = memberName(status.sessionId);
  return `<section class="decision-warning work-coordinator-offline" data-coordinator-offline>
    <strong>${tr("Coordinator unavailable")}</strong>
    <p>${zh
      ? `${html(who)} 当前不可用（${html(reasonText)}）。你可以继续等待，或立即接管此工作。`
      : `${html(who)} is currently unavailable (${html(reasonText)}). You can wait for it to return, or take over this work now.`}</p>
    <div class="work-row">${button("open", tr("Wait and refresh"), false, w.workId)}${button("takeover", tr("Take over"), true)}</div>
  </section>`;
}

function deliveryCard(w: Work) {
  const zh = language() === "zh-CN";
  const verified = Boolean(w.verification?.independentReviewPassed || w.verification?.state === "passed");
  const verDetail = w.verification?.independentReviewPassed
    ? tr("Independent review passed")
    : verified && w.verification?.totalChecks
      ? (zh
        ? `已通过 ${w.verification.passedChecks}/${w.verification.totalChecks} 项检查`
        : `${w.verification.passedChecks}/${w.verification.totalChecks} checks passed`)
      : tr("Delivered automatically after local checks. Not formally accepted or shared.");
  return `<section class="work-step work-delivery-card" data-delivery-card>
    <div class="work-row"><strong>${zh ? "已交付" : "Delivered"}</strong>
      ${verified ? `<span class="work-verified-badge" data-verified="true">${tr("Verified")}</span>` : ""}</div>
    <p>${html(verDetail)}</p>
    <small>${tr("Review the result below before relying on it. Request changes directly, or open More to formally accept or share.")}</small>
  </section>`;
}

function activityLabel(action: string) {
  const labels: Record<string, [string, string]> = {
    start: ["Started", "开始"], submit: ["Submitted", "提交"], dispatch: ["Assigned", "派发"],
    pause: ["Paused", "暂停"], resume: ["Resumed", "恢复"], cancel: ["Cancelled", "取消"],
    accept: ["Accepted", "签收"], retry: ["Retried", "重试"], revise: ["Revised", "修订"],
    review: ["Reviewed", "复核"], answer: ["Answered", "答复"], deliver: ["Delivered", "交付"],
  };
  return labels[action]?.[language() === "zh-CN" ? 1 : 0] ?? action.replaceAll("_", " ");
}

// Keep the full goal and constraints in the versioned detail.
function workHeading(text: string, expanded: boolean) {
  // Avoid duplicating a short goal above the decision materials.
  const limit = expanded ? 60 : 40;
  if (text.length <= limit) return text;
  const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  let count = 0;
  for (const part of graphemes.segment(text)) {
    if (count++ === limit) return text.slice(0, part.index).trimEnd() + "…";
  }
  return text;
}

function checkLabel(kind: string, checker: string) {
  const labels: Record<string, [string, string]> = {
    readable: ["Original available", "原件可用性"], report: ["Verification report", "验证报告"],
    build_passed: ["Build check", "构建检查"], json: ["JSON syntax", "JSON 格式"],
    sha256: ["File integrity", "内容完整性"], node_syntax: ["JavaScript syntax", "JavaScript 语法"],
  };
  return checker === "keelbay/" + kind && labels[kind]
    ? labels[kind][language() === "zh-CN" ? 1 : 0] : checker;
}

function checkResults(step: Step, side: "input" | "output") {
  const outputs = step.attempt?.items;
  const checks = step.verification?.filter(c =>
    !!outputs?.some(item => item.ref === c.ref) === (side === "output"));
  if (!checks?.length) return "";
  const available = checks.every(c => c.rule.kind === "readable");
  const title = side === "input"
    ? tr(available ? "Input availability" : "Input checks")
    : tr(available ? "Output availability" : "Output checks");
  const failed = checks.filter(c => c.outcome !== "passed").length;
  const evidence = side === "output" ? outputs : step.attempt?.inputs ?? step.release?.inputs;
  const rows = checks.map(c => {
    const name = evidence?.find(item => item.ref === c.ref)?.name;
    const displayName = name && outputName(name);
    const reason = c.rule.kind === "readable" && c.outcome === "passed" ? tr("This version is available.") : c.reason;
    return `<div class="work-check">${tag(c.outcome)} <span title="${html([name, c.checker].filter(Boolean).join(" · "))}">${displayName ? html(displayName) + " · " : ""}${html(checkLabel(c.rule.kind, c.checker))}</span><small>${html(reason)}</small></div>`;
  });
  return `<details class="work-checks" ${failed ? "open" : ""}>
    <summary>${title} · ${checks.length - failed}/${checks.length} ${language() === "zh-CN" ? "通过" : "passed"}${failed ? " · " + tr("Check needs attention") : ""}</summary>
    ${available ? `<small>${tr("Availability alone does not show that anyone read or accepted the content.")}</small>` : ""}
    ${rows.join("")}
  </details>`;
}

/** Render the supplied versions without acquiring more evidence or dispatching work.
 * `idScope: "inline"` omits global DOM IDs (`#workNote`, `#workQuestion`, `#workAnswer`,
 * `#workEvidence`, `#workRevise`) so `#deliveryInlineWork` relies on scoped `data-work-field`
 * selectors without document-wide ID collisions (`contract-check`, `RELEASE`). */
export function workDetail(
  w: Work,
  toolbar: string,
  discuss: string,
  review?: TeamOutcome,
  options: { idScope?: "dialog" | "inline" } = {},
) {
  const inlineScope = options.idScope === "inline";
  const noteIdAttr = inlineScope ? "" : ' id="workNote"';
  const evidenceIdAttr = inlineScope ? "" : ' id="workEvidence"';
  const decision = w.acceptances?.at(-1);
  const sealed = decision?.status === "active" || decision?.status === "suspended";
  const only = w.steps.length === 1 ? w.steps[0] : undefined;
  const resultFirst = canLeadWithResult(w, only);
  const draft = only && resultFirst ? submissionLabel(w, only.id, only.current) : "";
  const concise = draft ? (language() === "zh-CN" ? "交付成果 · " : "Result · ") + draft
    : only && only.title.length < w.objective.length ? only.title : w.objective;
  const showGoal = ["release", "accept", "verify", "review", "start"].includes(w.userDecision ?? "")
    || w.steps.some(s => s.release);
  const displayTitle = workHeading(draft || showGoal || sealed || w.userDecision === "answer" ? concise : w.objective, showGoal);
  const notice = decision?.status === "superseded" && !w.accepted
    ? `<p class="decision-warning">${tr("The previous acceptance covers an earlier revision. The current work needs its own review.")}</p>`
    : warning(decision?.status);
  const active = w.control === "active" && !sealed;
  const next = workAction(w);
  const humanOwner = w.owner === "user";
  const owner = w.ownerCurrent ? memberName(w.owner) : tr("Previous session");
  const needsCheck = (ref: string) =>
    w.steps.some(
      (s) => s.status === "verification_blocked" && s.verification?.some((v) => v.ref === ref && v.needsAttestation),
    );
  const canDecide =
    active &&
    (["release", "accept", "verify"].includes(w.userDecision ?? "") ||
      (w.userDecision === "review" && w.steps.some(s => s.status === "awaiting_review" && !s.attempt?.reviewGap)) ||
      w.steps.some(
        (s) =>
          s.release ||
          (humanOwner &&
            [
              "needs_recheck",
              "awaiting_submission",
              "rejected",
              "failed",
              "cancelled",
              "verification_blocked",
            ].includes(s.status)),
      ));
  const reuseSummary = (r: NonNullable<Work["reuse"]>[number]) => {
    const attempt = w.attempts.find((a) => a.id === r.attemptId);
    const label = attempt ? assignee(attempt) : tr("Previous attempt");
    const items = r.previous
      .map((ref) => w.attempts.flatMap((a) => a.items ?? []).find((i) => i.ref === ref)?.name)
      .filter(Boolean);
    const why: Record<string, string> = {
      equivalent_version: tr("The result and its conditions are unchanged. Kept the existing review."),
      content_changed: tr("The input changed. The earlier result cannot be reused."),
      reference_changed: tr("This review requires the exact originals. A reference changed."),
      context_changed: tr("Same content, different environment or inputs. Check again."),
      contract_changed: tr("The acceptance conditions changed. Check again."),
      identity_changed: tr("The assigned identity or authorization changed."),
    };
    return `<section class="work-step" data-reuse="${html(r.state)}">
     <div class="work-row"><strong>${html(label)}</strong>${tag(r.state)}</div>
     <small>${html(items.join(" · "))}</small>
     <p>${html(why[r.reason] ?? r.reason.replaceAll("_", " "))}</p>
     <details><summary>${tr("Compare original references")}</summary>
       <small>${tr("Previous")} · ${html(r.previous.join(", "))}</small>
       <small>${tr("Current")} · ${html(r.current.join(", "))}</small></details></section>`;
  };
  const origin = (e: Evidence) => {
    if (e.ref.startsWith("release:")) return tr("Shared result · ");
    const p = e.manifest?.producer;
    if (!p || (resultFirst && p.stepId === only?.id)) return "";
    const i = w.steps.findIndex((s) => s.id === p.stepId);
    return (i < 0 ? html(p.stepId) : tr("Step ") + (i + 1)) + " · ";
  };
  const originals: string[] = [];
  const originalText = (body: string, css = "", tag: "pre" | "span" = "pre") =>
    `<${tag} class="${css}" data-work-text="${originals.push(body) - 1}"></${tag}>`;
  const pending = new Set(w.pendingOriginals);
  const navigation = outputNavigation(w.steps);
  const show = (e: Evidence, output = false, purpose = "") => {
    const r = e.report;
    const verified = w.attestations?.find((a) => a.ref === e.ref);
    const teamReview = w.rule?.module === "team" && e.manifest?.producer?.stepId === "review";
    const selected =
      teamReview && e.name === "selection"
        ? w.steps.find((s) => s.attempt?.items?.some((i) => i.ref === e.text))
        : undefined;
    const link = output && navigation.link(e, !!selected);
    const message = link || (selected
      ? html(assignee(selected))
      : teamReview && e.name === "selection" && e.text === "none"
        ? tr("No answer endorsed")
        : e.text.includes("\0") ? originalText(e.text, "original-copy") : richText(e.text, false));
    const label = e.attachment ? tr("Message attachment") : teamReview && e.name === "selection" ? tr("Selected author") : outputName(e.name) ?? tr("Result");
    const version = e.sharedVersion;
    const versionLabel = version?.status === "unavailable" ? tr("Unavailable")
      : !version?.requireCurrent ? tr("Pinned")
      : version.status === "supported" ? tr("No longer current") : tr("Current required");
    return `<div class="work-output${e.attachment && !pending.has(e.ref) ? " input-file" : ""}" ${output ? navigation.anchor(e) : ""}><div class="output-label" title="${html(e.name)}">${origin(e)}${html(label)}${purpose ? " · " + purpose : ""}${e.file && !e.attachment ? " · " + tr("File summary") : ""}</div>
      ${output ? navigation.requests(e) : ""}
      ${version ? `<small class="shared-version">${tr("Revision")} ${version.workRevision} · ${versionLabel}</small>` : ""}
      ${e.attachment
        ? ""
        : `<div class="output-content">${message}</div>`}${
      e.file
        ? `<small>${html(e.file.name)} · v${e.file.version} · ${e.file.byteSize.toLocaleString(language())} ${tr("bytes")}</small>
      ${fileActions(e, active && pending.has(e.ref))}`
        : ""
    }${e.patch ? `<small>${html(e.patch.repository)} · ${html(e.patch.base.slice(0, 12))} · ${tr("File changes")} · ${e.patch.files.length}</small>` : ""}${
      r
        ? `<div class="work-report">${tag(r.outcome)} <strong>${html(r.checker)} · ${html(r.checkerVersion)}</strong>
      <small>${html(r.environment)} · ${html(r.testedVersion)}</small>${originalText(r.log)}
      ${
        verified
          ? tr("Checked · ") + html(verified.note)
          : active && needsCheck(e.ref)
            ? button("verify", tr("Confirm independent check"), false, e.ref)
            : ""
      }</div>`
        : ""
    }
      ${output ? navigation.comparison(e, originalText) : ""}
      <details class="output-source tech-details"><summary>${e.file ? tr("File details and version") : tr("Original and version")}</summary>
        ${e.manifest?.producer ? `<small>${tr("Work revision")} ${e.manifest.producer.workRevision} · ${html(e.manifest.producer.stepId)} · ${tr("step revision")} ${e.manifest.producer.stepRevision}</small>` : ""}
        ${e.patch ? `<small>${html(e.patch.repository)} · ${html(e.patch.base)}</small>
          <ol class="work-manifest">${e.patch.files.map(path => `<li data-work-text="${originals.push(path) - 1}"></li>`).join("")}</ol>` : ""}
        <small>${html(e.ref)}</small>
        ${e.contentHash ? `<small>SHA-256 · ${html(e.contentHash)}</small>` : ""}
        ${e.attachment
          ? `<small>${tr("Message")} · v${e.attachment.revision}</small><small>${tr("Message ID")} · ${html(e.attachment.messageId)}</small>`
          : originalText(e.file ? e.text : inlineBody(e), "original-copy")}</details></div>`;
  };
  const accepting = w.userDecision === "accept";
  const corrections = accepting ? w.steps.filter(s => s.correction && !s.attempt?.reviewGap) : [];
  // ux-check: When independent review already confirmed the deliverables with 0 open change requests,
  // demote "Request changes" from a competing primary-row button into a quiet secondary text link.
  const independentReviewConfirmed =
    Boolean(w.verification?.independentReviewPassed) ||
    w.steps.some(
      (s) =>
        Boolean(s.reviewMode && s.reviewMode !== "self") &&
        Boolean(s.attempt?.items?.length) &&
        !s.attempt?.changeRequests?.length &&
        !s.attempt?.reviewGap &&
        s.status === "delivered",
    );
  const changeLinks = corrections
    .map(
      (s) =>
        `<button type="button" class="${independentReviewConfirmed ? "text-button work-demoted-change" : "button secondary"}" data-feedback-for="${html(s.id)}">${tr("Request changes")}${corrections.length > 1 ? " · " + html(assignee(s)) : ""}</button>`,
    )
    .join("");
  // ux-check: In multi-step inline acceptance view, deduplicate authoritative deliverables into ONE
  // concise section and fold per-step attachment echoes into a collapsible `<details>` so the same
  // files are never listed 3 times on one screen.
  const dedupInlineMultiStep = inlineScope && accepting && w.steps.length > 1;
  const dedupDeliverablesHtml = dedupInlineMultiStep
    ? (() => {
        const seenRefs = new Set<string>();
        const uniqueItems: Evidence[] = [];
        for (const st of w.steps) {
          for (const item of st.attempt?.items ?? []) {
            if (seenRefs.has(item.ref)) continue;
            seenRefs.add(item.ref);
            uniqueItems.push(item);
          }
        }
        if (!uniqueItems.length) return "";
        const zh = language() === "zh-CN";
        return `<section class="work-step work-dedup-deliverables" data-dedup-deliverables>
          <div class="work-row"><strong>${zh ? "权威交付原件清单" : "Authoritative deliverables"}</strong><small>${uniqueItems.length}</small></div>
          ${uniqueItems.map((item) => show(item, true)).join("")}
        </section>`;
      })()
    : "";
  // Restrict first-person "Your blind review is submitted" strictly to an actual self-assigned blind seat;
  // in the Owner Web UI (direct or coordinator-delegated), never leak first-person reviewer copy,
  // and omit duplicate owner progress notices inside `#deliveryInlineWork` (`UX-B3-04` — Audit panel renders it once).
  const blindSubmittedSelf =
    !inlineScope &&
    !w.accepted &&
    !sealed &&
    w.steps.some(
      (s) =>
        s.reviewMode === "blind" &&
        s.assignee.sessionId === "user" &&
        (s.status === "delivered" || s.status === "awaiting_review") &&
        Boolean(s.attempt?.items?.length),
    ) &&
    (w.state === "working" ||
      w.steps.some(
        (s) => s.reviewMode === "blind" && ["assignment_sent", "dispatching", "queued", "held", "ready", "pending"].includes(s.status),
      ));
  const blindNotice = blindSubmittedSelf
    ? `<section class="work-step work-blind-submitted" data-blind-submitted-notice role="status">
        <strong>${language() === "zh-CN" ? "本席评审已提交" : "Blind review submitted"}</strong>
        <p>${language() === "zh-CN"
          ? "已提交的盲审席位无需重复提交；其余盲审席位或所有者验收正在保密进行中。"
          : "Your blind review is submitted; peer blind review or owner acceptance is in progress (no further action needed)."}</p>
      </section>`
    : "";
  const delivered = w.state === "delivered" && !w.accepted && !sealed;
  const invalidatedDelivery = w.lastDeliveryStatus === "invalidated";
  const invalidatedStatuses = new Set(["stale", "needs_recheck", "permission_changed", "verification_blocked", "module_unavailable"]);
  const renderedBlockedSteps = new Set(w.steps.flatMap((s) => (s.blocker ? [s.blocker.stepId] : [])));
  const extraBlockers = (w.blockedSteps ?? []).filter((b) => !renderedBlockedSteps.has(b.stepId));
  const goal = displayTitle !== w.objective ? `<details class="work-goal" ${showGoal && (!resultFirst || !w.completionPolicy || w.completionPolicy === "legacy") ? "open" : ""}><summary>${tr("Goal and constraints")}</summary><p data-work-text="${originals.push(w.objective) - 1}"></p></details>` : "";
  const followSuspendedInline = inlineScope && decision?.status === "suspended";
  const effectiveToolbar = toolbar || (followSuspendedInline ? button("open", tr("Refresh"), false, w.workId) : "");
  const markup = `<div class="work-row work-toolbar">${effectiveToolbar}${accepting ? discuss : tag(w.state, "work")}</div>
    ${(inlineScope && !followSuspendedInline) || decision?.status === "active" ? "" : `<div data-follow-work="${html(w.workId)}" data-stamp="${html(w.progressStamp)}" role="status" hidden></div>`}
    ${notice}
    ${invalidatedDelivery ? `<section class="decision-warning" role="alert" data-delivery-invalidated data-stale-delivery-blocked><strong>${tr("Previous delivery invalidated")}</strong><p>${tr("An input, source version, or permission changed after delivery. The old result can no longer be treated as current.")}</p>
      ${w.revisionMode === "revise" && w.owner === "user" && w.control !== "cancelled"
        ? button("review-inputs", language() === "zh-CN" ? "核对输入并修订" : "Review inputs and revise", true)
        : ""}</section>` : ""}
    <div class="work-brief" ${sealed ? `data-decision="${html(decision.id)}" data-status="${decision.status}" data-work-id="${html(w.workId)}"` : ""}>
      ${w.userDecision === "limits" ? `<div class="work-row" data-work-limit>
        <strong>${html([...new Set(w.steps.flatMap(s => s.limit ? [reasonShort[s.limit]] : []))].join(" · "))}</strong>
        <button type="button" class="button secondary" data-open-rules="room" data-origin="${html(w.roomId)}">${tr("Review room limits")}</button>
        </div><p>${tr("The held assignment has not started. Changing room limits can also release other waiting assignments.")}</p>`
        : next ? `<strong>${html(next)}</strong>` : ""}
      ${w.project ? `<small data-project-pin data-project-id="${html(w.project.id)}">${tr("Project")} · ${tr("Revision")} ${w.project.revision}</small>` : ""}
      <small>${stepCount(w.steps)} · ${html(owner)}${w.revision > 1 ? ` · ${tr("Revision")} ${w.revision}` : ""}</small>
      ${!accepting && w.state === "awaiting_acceptance" ? `<p>${language() === "zh-CN" ? `等待 ${html(owner)} 核对成果。` : `Waiting for ${html(owner)} to check the results.`}</p>` : ""}
    </div>
    ${delivered ? deliveryCard(w) : ""}
    ${blindNotice}
    ${coordinatorOfflineBanner(w)}
    ${extraBlockers.map((b) => blockerBanner(b, w)).join("")}
    ${workQuestions(w, inlineScope ? "inline" : "dialog")}
    ${w.steps.some(s => s.release) ? `<p class="decision-warning" data-approval-pending>${tr("Approval required before starting this step")}</p>` : ""}
    ${pending.size ? `<p class="decision-warning" data-originals-pending>${tr("Open before approval")} · ${pending.size}</p>` : ""}
    ${resultFirst ? "" : goal}
    ${revisionChanges(w)}
    ${outcome(w, review, originalText)}
    ${dedupDeliverablesHtml}
    ${dedupInlineMultiStep ? `<details class="work-step-details" data-step-details><summary>${language() === "zh-CN" ? `各步骤执行与附件明细 · ${w.steps.length} 步` : `Step execution & attachment details · ${w.steps.length} steps`}</summary>` : ""}
    ${w.steps
      .map((s, index) => {
        const edge = w.rule?.data.edges.find((e) => e.id === s.id);
        const gap = s.attempt?.items && s.attempt.reviewGap;
        const canReview = active && humanOwner && s.status === "awaiting_review" && !gap;
        const requests = s.attempt?.items ? (s.attempt.changeRequests ?? []) : [];
        const criteria = s.criteria?.map(c => `<small>${html(c)}</small>`).join("") ?? "";
        const contested = requests.length > 0 && s.status === "awaiting_review";
        const output = () => s.attempt?.items?.map(e => show(e, true)).join("") ?? "";
        const stepDetails = s.title === w.objective || s.title === displayTitle ? "" : `<p>${html(s.title)}</p>`;
        const standards = stepDetails + criteria;
        const zh = language() === "zh-CN";
        return `<section class="work-step" data-step-id="${html(s.id)}" ${resultFirst ? "data-result-first" : ""}><div class="work-row"><strong title="${html(s.title || s.id)}">${w.steps.length > 1 ? tr("Step ") + (index + 1) + " · " : ""}${html(assignee(s))}</strong>${tag(s.status)}</div>
        ${resultFirst ? output() + goal : ""}
        ${s.attempt?.redo ? `<details class="work-redo"><summary>${tr("Why this was redone")}</summary><p>${html(s.attempt.redo.reason)}</p>
          ${s.reviewNotes?.length ? `<small>${tr("Attached review reasons")}</small>${s.reviewNotes.map(note =>
            `<div class="work-feedback-item" data-attached-reason><strong>${html(note.item)}</strong><p>${html(note.reason)}</p></div>`
          ).join("")}` : ""}</details>` : ""}
        ${explainInputs(edge, w.steps)}

        ${(resultFirst || sealed) && standards ? `<details><summary>${tr("Review criteria")}</summary>${standards}</details>` : standards}
        ${s.reviewMode ? `<small data-review-mode>${language() === "zh-CN" ?
          ({ self: "自检", independent: "独立复核", blind: "盲审" })[s.reviewMode] :
          ({ self: "Self-check", independent: "Independent review", blind: "Blind review" })[s.reviewMode]}</small>` : ""}
        ${s.requiredResources?.length ? `<details><summary>${zh ? "必读原件" : "Required originals"} · ${s.requiredResources.length}</summary>${s.requiredResources.map(id => `<small>${html(humanizeResourceRef(id, zh))}</small>`).join("")}</details>` : ""}
        ${!s.attempt?.items?.length || s.uploadUnavailable ? originalRequirements(s) : ""}
        ${s.requireInputReview && !s.attempt?.items ? `<small>${tr("An explicit decision on the upstream results is required.")}</small>` : ""}
        ${gap ? `<section class="work-change-request" data-review-gap>
          <strong>${tr("Evidence needed to finish this review")}</strong>
          <p data-work-text="${originals.push(gap) - 1}"></p>
          <small>${tr("Resolve this gap before another review. No correction was requested.")}</small>
        </section>` : ""}
        ${!gap && s.attempt?.items && !requests.length && w.rule?.module === "plan" && s.attempt.inputs.some(isStepOutput)
          ? `<small data-input-decision>${tr(s.attempt.changeRequests
            ? edge?.inputs.some(i => i.review)
              ? "No corrections requested for the review subjects."
              : "This step confirmed no corrections were needed to its inputs."
            : "No formal change request from this step to its input providers.")}</small>` : ""}
        ${s.attempt?.pendingResult ? `<p class="decision-warning" data-pending-result>${tr("A result is saved but unconfirmed. It cannot be reviewed or accepted yet.")}</p>` : ""}
        ${s.status === "awaiting_submission" && s.blocker?.code !== "awaiting_submission" ? `<p>${missingResult(s.attempt?.turnEnded?.outcome)} ${tr("Check the original session before trying again.")}</p>${usagePanel(s.assignee.sessionId, s.assignee.epoch)}` : ""}
        ${s.delivery?.reason ? `<small>${tr("Message delivery")} · ${html(reasonLabels[s.delivery.reason] ?? s.delivery.reason.replaceAll("_", " "))}</small>` : ""}
        ${
          s.release
            ? `<div class="work-release" data-approval-index="${index}"><strong>${s.effect === "external" ? tr("External action") : tr("Scope not confirmed")}</strong>
        <p>${tr("Review these inputs and enter your decision below. Approval starts this step once.")}</p>
        ${s.release.inputs.map(e => show(e, false, reviewPurpose(edge, e))).join("") || `<small>${tr("No input files or messages are bound.")}</small>`}</div>`
            : ""
        }
        ${s.pendingReports?.map(e => show(e)).join("") ?? ""}
        ${s.status === "needs_recheck" && !s.recheck ? `<p>${tr("A shared result has a newer revision. Review the required version before continuing.")}</p>` : ""}
        ${s.status === "stale" && s.attempt?.inputs.some(i=>i.ref.startsWith("release:")) ? `<p>${tr("An input or its access has changed. The original is shown for reference.")}</p>` : ""}
        ${s.attempt?.inputs.length ? `<details data-input-attempt="${html(s.current ?? "")}"><summary>${tr("Bound inputs")}</summary>${s.attempt.inputs.map(e => show(e, false, reviewPurpose(edge, e))).join("")}</details>` : ""}
        ${s.blocker && !gap && !(invalidatedDelivery && invalidatedStatuses.has(s.status)) ? blockerBanner(s.blocker, w, s) : ""}
        ${s.blocker?.code === "awaiting_submission" ? usagePanel(s.assignee.sessionId, s.assignee.epoch) : ""}
        ${checkResults(s, "input")}
        ${resultFirst || (invalidatedDelivery && invalidatedStatuses.has(s.status)) ? "" : output()}
        ${checkResults(s, "output")}
        ${recoveryForm(w, s)}
        ${dedupInlineMultiStep ? "" : correctionForm(w, s, { hoisted: Boolean(accepting && changeLinks), showAssignee: corrections.length > 1 })}
        ${requests
          .map((request) => {
            const original = w.attempts.find((a) => a.items?.some((i) => i.ref === request.ref));
            const producer = w.steps.find((other) => other.id === original?.stepId);
            const item = original?.items?.find(i => i.ref === request.ref);
            const displayItemName = item?.file?.name || (item ? humanizeDeliverableName(item.name, zh) : "");
            const name = original && item ? [assignee(original), displayItemName].filter(Boolean).join(" · ") : tr("Original");
            return `<section class="work-change-request" ${navigation.requestAnchor(s, request.ref)}><strong>${contested ? tr("Correction requested") : tr("Earlier concern")} · ${html(name)}</strong>
            ${request.quote ? `<small>${tr("Quoted from this original")}</small>${originalText(request.quote, "review-quote")}` : ""}
            <p>${html(request.reason)}</p>
            ${canReview && item?.file ? button("download", tr("Download disputed original"), false, request.ref) : ""}
            ${canReview && producer ? correctionLink(producer, s.id, request.ref) : ""}
            ${contested && !humanOwner ? `<small>${language() === "zh-CN" ? `等待 ${html(owner)} 处理异议。` : `Waiting for ${html(owner)} to resolve this.`}</small>` : ""}</section>`;
          })
          .join("")}
        ${s.attempt?.review ? `<p data-step-review>${s.attempt.review.overrideChanges ? tr("Concern overruled") : html(progressLabel(s.attempt.review.verdict))}${s.attempt.review.actor ? ` · ${html(decisionAuthor(s.attempt.review.actor, s.attempt.review.actorEpoch))}` : ""} · ${html(s.attempt.review.reason)}</p>` : ""}
        <div class="work-row">
        ${active && s.status === "awaiting_release" && s.release ? button("release", tr("Approve and start"), true, s.id) : ""}
        ${active && w.userDecision === "start" && s.status === "ready" ? button("dispatch", tr("Confirm start"), true, s.id) : ""}
        ${gap && active && s.release ? button("retry", tr("Approve and redo"), true, s.id) : ""}
        ${canReview ? (contested ? button("override", tr("Overrule with reason"), false, s.id) : button("approve", tr("Approve step"), !!s.requireReview, s.id)) + button("reject", contested ? tr("Return review") : tr("Return"), false, s.id) : ""}
        ${active && humanOwner && s.recheck ? button("retry", tr("Run under new conditions"), true, s.id) : ""}
        ${active && humanOwner && s.attempt?.items && s.status === "verification_blocked" && s.effect === "local" && !s.attempt.items.some((i) => needsCheck(i.ref)) ? button("retry", tr("Redo step"), false, s.id) : ""}
        ${active && (humanOwner || s.release) && ["awaiting_submission", "rejected", "failed", "cancelled"].includes(s.status) ? button("retry", s.release ? tr("Approve and redo") : tr("Redo step"), true, s.id) : ""}
        </div></section>`;
      })
      .join("")}
    ${dedupInlineMultiStep ? "</details>" + w.steps.map((s) => correctionForm(w, s, { hoisted: Boolean(accepting && changeLinks), showAssignee: corrections.length > 1 })).join("") : ""}
    ${
      w.accepted
        ? `<p>${tr("Accepted")} · ${html(w.accepted.note)}</p>`
        : w.control === "cancelled" || sealed
          ? ""
          : delivered
            ? `<details class="work-more" data-work-more><summary>${tr("More")}</summary>
      <section class="work-step" data-formal-accept>
        <strong>${tr("Confirm this version")}</strong>
        <p>${language() === "zh-CN" ? "正式签收这一版本。签收不会自动分享成果，也不会自动用于学习。" : "Sign off on this version. It won’t be shared or used for learning automatically."}</p>
        <label>${tr("Decision note")}<textarea rows="2"${noteIdAttr} data-work-field="note" placeholder="${tr("Evidence, limitations or reason")}" maxlength="2048"></textarea></label>
        <div class="work-accept-prereqs" data-accept-prereqs role="status" aria-live="polite"></div>
        <div class="work-row">${button("accept", tr("Confirm this version"), false)}${button("confirm-and-share", tr("Confirm and share"), false)}</div>
      </section>
      </details>
      <div class="work-row">${discuss}${button(active ? "pause" : "resume", active ? tr("Pause") : tr("Resume"))}</div>
      <details><summary>${tr("Work controls")}</summary><div class="work-row">${!humanOwner ? button("takeover", tr("Take over")) : ""}${button("cancel", tr("Cancel work"))}</div></details>`
            : `<div class="${accepting ? "work-accept-actions" : ""}">${canDecide ? `<label>${tr("Decision note")}<textarea rows="2"${noteIdAttr} data-work-field="note" placeholder="${tr("Evidence, limitations or reason")}" maxlength="2048"></textarea></label>` : ""}
      ${accepting ? `<div class="work-accept-prereqs" data-accept-prereqs role="status" aria-live="polite"></div>` : ""}
      <div class="work-row">${accepting ? button("accept", tr("Accept work"), true) + (independentReviewConfirmed ? "" : changeLinks) : ""}
      ${["access", "submission"].includes(w.userDecision ?? "") ? button("access", tr("Review access")) : ""}${accepting ? "" : discuss}
      ${button(active ? "pause" : "resume", active ? tr("Pause") : tr("Resume"))}</div>
      ${accepting && independentReviewConfirmed && changeLinks ? `<div class="work-demoted-changes" data-demoted-changes="true"><small class="muted">${language() === "zh-CN" ? "独立审阅已确认，如需退回：" : "Review confirmed — still need revisions?"}</small>${changeLinks}</div>` : ""}</div>
      <details><summary>${tr("Work controls")}</summary><div class="work-row">${!humanOwner ? button("takeover", tr("Take over")) : ""}${button("cancel", tr("Cancel work"))}</div></details>`
    }
    ${reviseSection(w, inlineScope ? "inline" : "dialog")}
    ${
      w.acceptances?.length
        ? `<details><summary>${tr("Acceptance history")} · ${w.acceptances.length}</summary>
      ${w.acceptances
        .map(
          (a) => `<section class="work-step">${tag(a.status)} · ${tr("Revision")} ${a.workRevision}
        <small>${html(decisionAuthor(a.actor, a.actorEpoch))} · ${html(new Date(a.at).toLocaleString(language()))}</small>
        <p>${html(a.note)}</p>${a.invalidatedByRef ? `<details><summary>${language() === "zh-CN" ? "查看变更来源" : "View change reference"}</summary><code>${html(a.invalidatedByRef)}</code></details>` : ""}</section>`,
        )
        .join("")}</details>`
        : ""
    }
    ${
      w.reuse?.length
        ? `<details><summary>${tr("Rechecked inputs")} · ${w.reuse.length}</summary>
      ${w.reuse.map(reuseSummary).join("")}</details>`
        : ""
    }
    ${
      w.attempts.some((a) => a.items && !w.steps.some((s) => s.current === a.id))
        ? `<details><summary>${tr("Earlier versions")}</summary>${w.attempts
            .filter((a) => a.items && !w.steps.some((s) => s.current === a.id))
            .flatMap((a) =>
              a.items!.map(i => `<section class="work-output">
                <small>${html(assignee(a))} · ${html(submissionLabel(w, a.stepId, a.id) || a.stepId)} / ${html(outputName(i.name) ?? tr("Result"))} · ${tr("Revision")} ${a.revision}</small>
                ${originalText(i.file ? i.text : inlineBody(i), "original-copy")}
                ${i.file ? `<small>${html(i.file.name)} · v${i.file.version}</small>${fileActions(i, false)}`
                  : button("download", tr("Download original"), false, i.ref)}
                <details><summary>${tr("Original and version")}</summary><small>${html(i.ref)}</small></details></section>`),
            )
            .join("")}</details>`
        : ""
    }
    <section class="work-separator"><div class="work-row">${decision ? button("results", w.accepted ? tr("Share results") : tr("Result access")) : ""}${button("evidence", tr("Read and usage history"))}</div><div${evidenceIdAttr} data-work-field="evidence"></div></section>
    <details><summary>${tr("Activity")} · ${w.log.length}</summary>${w.log.map((l) => `<small>${html(new Date(l.at).toLocaleString(language()))} · ${tr("Revision")} ${l.revision} · ${html(activityLabel(l.action))} ${html(l.reason ?? "")}</small>`).join("")}</details>`;
  // Insert original characters only after HTML parsing. Preserve CRLF,
  // leading newlines and NUL in both logs and the exact report body.
  const mount = (root: HTMLElement) => {
    root.innerHTML = markup;
    bindQuestion(root, w, options.idScope ?? "dialog");
    bindRecovery(root);
    bindCorrections(root);
    bindUsage(root);
    navigation.bind(root);
    for (const node of root.querySelectorAll<HTMLElement>("[data-work-text]"))
      appendOriginal(node, originals[Number(node.dataset.workText)]!);
    // ux-check + ux-check: Keep Accept button visual/semantic readiness and explicit remaining-prerequisites checklist
    // live-synchronized with unread required originals and the decision note field.
    const livePendingOriginals = new Set<string>(w.pendingOriginals ?? []);
    const syncAcceptPrereqs = () => {
      const remaining = new Set<string>(livePendingOriginals);
      for (const el of root.querySelectorAll<HTMLElement>("[data-unread-file]")) {
        if (el.dataset.unreadFile) remaining.add(el.dataset.unreadFile);
      }
      const unreadCount = remaining.size;
      const pendingBanner = root.querySelector<HTMLElement>("[data-originals-pending]");
      if (pendingBanner) {
        pendingBanner.hidden = unreadCount === 0;
        if (unreadCount > 0) pendingBanner.textContent = `${tr("Open before approval")} · ${unreadCount}`;
      }
      const acceptBtn = root.querySelector<HTMLButtonElement>('[data-work="accept"]');
      const prereqEl = root.querySelector<HTMLElement>("[data-accept-prereqs]");
      if (!acceptBtn || !prereqEl) return;
      const zh = language() === "zh-CN";
      const noteEl = root.querySelector<HTMLTextAreaElement>('[data-work-field="note"]');
      const hasNote = Boolean(noteEl?.value.trim());
      const ready = unreadCount === 0 && hasNote;
      // Hard-disable whenever required originals remain unread (`ux-check`/`ux-check`); when only the decision
      // note is missing, keep `.is-blocked` visual state + live checklist so clicking jumps focus
      // directly into `[data-work-field="note"]` with an explicit alert (zero silent dead clicks).
      acceptBtn.disabled = unreadCount > 0;
      acceptBtn.dataset.acceptReady = String(ready);
      acceptBtn.classList.toggle("is-blocked", !ready);
      prereqEl.classList.toggle("is-ready", ready);
      if (ready) {
        prereqEl.classList.remove("is-alert");
        prereqEl.textContent = zh ? "✓ 已满足全部验收前置条件，可点击验收通过" : "✓ Ready to accept";
        acceptBtn.removeAttribute("title");
        return;
      }
      let msg: string;
      if (unreadCount > 0 && !hasNote) {
        msg = zh
          ? `还需查看剩余 ${unreadCount} 份必读原件，并填写验收说明`
          : `Still needed: view ${unreadCount} remaining required ${unreadCount === 1 ? "original" : "originals"} and enter a decision note`;
      } else if (unreadCount > 0) {
        msg = zh
          ? `还需查看剩余 ${unreadCount} 份必读原件`
          : `Still needed: view ${unreadCount} remaining required ${unreadCount === 1 ? "original" : "originals"}`;
      } else {
        msg = zh ? "还需填写验收说明后方可验收通过" : "Enter a decision note to enable acceptance";
      }
      prereqEl.textContent = msg;
      acceptBtn.title = msg;
    };
    const noteInput = root.querySelector<HTMLTextAreaElement>('[data-work-field="note"]');
    noteInput?.addEventListener("input", () => {
      noteInput.removeAttribute("aria-invalid");
      syncAcceptPrereqs();
    });
    root.addEventListener("keelbay:original-read", (event) => {
      const detail = (event as CustomEvent<{ ref?: string; workId?: string; revision?: number }>).detail;
      // Ignore stale cross-work or cross-revision read callbacks (`ux-check`).
      if (detail?.workId && detail.workId !== w.workId) return;
      if (detail?.revision !== undefined && detail.revision !== w.revision) return;
      if (detail?.ref) {
        livePendingOriginals.delete(detail.ref);
        const sel = `[data-unread-file="${CSS.escape(detail.ref)}"]`;
        for (const el of root.querySelectorAll<HTMLElement>(sel)) {
          delete el.dataset.unreadFile;
          el.textContent = tr("Original returned in full");
        }
        w.pendingOriginals = [...livePendingOriginals];
      }
      syncAcceptPrereqs();
    });
    syncAcceptPrereqs();
  };
  return { displayTitle, mount };
}
