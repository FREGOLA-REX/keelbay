import { language, tr } from "./locale.js";
import { api } from "./api.js";
import { escapeHtml as html } from "./format.js";
import { button, decisionAuthor, memberName } from "./work-controls.js";
import type { Evidence, Work } from "./work-model.js";

type FormatMatch = { ref: string; verdict: "pass" | "flag" };
type Audit = {
  reads: {
    actor: string;
    epoch: number;
    ref: string;
    at: string;
    hash: string;
    attemptId: string | null;
    via: string;
    start: number;
    end: number;
    total: number;
  }[];
  nextAfter: number | null;
  attempts: {
    id: string;
    inputs: string[];
    inputCoverage?: { ref: string; coverage: "none" | "partial" | "complete" }[];
    requestedChanges?: string[];
    overriddenBy?: string;
    overriddenByEpoch?: number;
    supplied: string[];
    originals?: { version: string; coverage: "unknown" | "none" | "partial" | "complete" }[];
    agent?: { name?: string; revision: number };
    checks?: {
      version: string;
      calls: number;
      unknown: number;
      inputs: FormatMatch[];
      outputs: FormatMatch[];
    }[];
    consumption?: { actor: string; refs: string[]; resources?: string[] };
  }[];
};

type Usage = Audit["attempts"][number];

function methodPrefix(a: Usage, index: number) {
  return index >= 0 && (a.checks?.length ?? 0) > 1 ? tr("Method ") + (index + 1) + " · " : "";
}

function formatLabel(verdict: FormatMatch["verdict"]) {
  return verdict === "pass" ? tr("Format passed") : tr("Format flagged");
}

// The server matches bytes within one assignment and method. Keep those
// exact references separate from the reviewer's decision about each input.
function inputHistory(a: Usage, step?: Work["attempts"][number]) {
  if (!a.inputCoverage?.length) return "";
  const label = {
    none: tr("No matching receipt"),
    partial: tr("Part of original returned"),
    complete: tr("Full original returned"),
  };
  const badges = new Map<string, string>();
  if (step) a.checks?.forEach((check, index) => {
    for (const { ref, verdict } of check.inputs) {
      const text = methodPrefix(a, index) + formatLabel(verdict);
      const badge = `<span data-input-format="${html(verdict)}">${text}</span>`;
      badges.set(ref, (badges.get(ref) ?? "") + badge);
    }
  });
  const rows = a.inputCoverage.map(({ ref, coverage }, index) => {
    const item = step?.inputs.find(i => i.ref === ref);
    const source = item?.manifest?.producer?.stepId;
    const name = item?.name ?? `${tr("Input")} ${index + 1}`;
    const title = [source, name, item?.file?.name].filter(Boolean).join(" / ");
    // A later retry may have a different verdict for a similarly named file.
    const requested = a.requestedChanges?.includes(ref);
    const reason = requested && step?.changeRequests?.find(r => r.ref === ref)?.reason;
    const concern = tr("Correction requested") + (a.overriddenBy
      ? (language() === "zh-CN" ? " · 驳回人 " : " · Overruled by ") + html(decisionAuthor(a.overriddenBy, a.overriddenByEpoch))
      : "");
    return `<li data-input-coverage="${coverage}">
      ${badges.has(ref)
        ? `<div class="input-format-row"><strong>${html(title)}</strong>${badges.get(ref)}</div>`
        : `<strong>${html(title)}</strong>`}
      <small>${label[coverage]} · ${a.consumption?.refs.includes(ref) ? tr("Use declared") : tr("No use declared")}</small>
      ${reason
        ? `<details><summary class="input-concern">${concern}</summary><small>${html(reason)}</small></details>`
        : requested ? `<small class="input-concern">${concern}</small>` : ""}
    </li>`;
  });
  return `<ul class="input-history">${rows.join("")}</ul>
    <div data-assignee-reads="${html(a.id)}">
      ${button("receipts", tr("Show assignee receipts"), false, JSON.stringify({ assigneeAttemptId: a.id }))}
    </div>`;
}

function checkedContent(a: Usage, step?: Work["attempts"][number]) {
  const checks = a.checks;
  if (!checks?.length || !step) return "";
  function coverage(label: string, matches: FormatMatch[], items: Evidence[]) {
    if (!items.length) return "";
    const other = items.length - matches.length;
    const rows = matches.map(({ ref, verdict }) => {
      const index = items.findIndex((item) => item.ref === ref);
      const name = items[index]?.name ?? label;
      const title = items.length > 1 ? label + " " + (index + 1) + " · " + name : name;
      return `<small>${html(title)} · ${formatLabel(verdict)}</small>`;
    });
    if (other > 0) {
      const quantity = items.length === 1 ? "this " + label.toLowerCase() : other + " of " + items.length + " " + label.toLowerCase() + "s";
      const subject = items.length === 1 ? "此项" + label : `${items.length} 项${label}中有 ${other} 项`;
      rows.push(language() === "zh-CN" ? `<small>${subject}未找到相应检查记录。</small>` : `<small>No matching check on record for ${quantity}.</small>`);
    }
    return `<small><b>${label}${language() === "zh-CN" ? "" : "s"}</b></small>${rows.join("")}`;
  }
  function inputs(matches: FormatMatch[], items: Evidence[]) {
    // Older evidence may lack per-input read coverage. Keep the original list in that case.
    if (!a.inputCoverage?.length) return coverage(tr("Input"), matches, items);
    const total = a.inputCoverage.length;
    const flagged = matches.filter(m => m.verdict === "flag").length;
    const passed = matches.length - flagged;
    const missing = total - matches.length;
    return language() === "zh-CN"
      ? `<small>输入 · ${passed} 项格式通过 · ${flagged} 项存疑${missing ? " · " + missing + " 项无匹配记录" : ""}</small>`
      : `<small>Inputs · ${passed} passed · ${flagged} flagged${missing ? " · " + missing + " without a matching check" : ""}</small>`;
  }
  const scope = tr("Format checks only. Verify values and claims against the originals.");
  return `<small class="work-check-scope">${scope}</small>` + checks.map((check, index) => {
    const method = methodPrefix(a, index);
    const calls = language() === "zh-CN" ? `${check.calls} 次检查` : check.calls === 1 ? "1 check" : check.calls + " checks";
    return `<div class="work-check-record">
      <small>${method}${calls} · ${a.consumption?.resources?.includes(check.version) ? tr("Use declared") : tr("No use declared")}</small>
      ${inputs(check.inputs, step.inputs)}
      ${coverage(tr("Output"), check.outputs, step.items ?? [])}
      ${check.unknown ? `<small>${language() === "zh-CN" ? "缺少内容凭据的历史调用" : "Earlier calls without content evidence"} · ${check.unknown}</small>` : ""}
    </div>`;
  }).join("");
}

function usageHistory(w: Work, audit: Audit) {
  const attempts = new Map(w.attempts.map((a) => [a.id, a]));
  const numbers = new Map<string, number>();
  return `<p>${tr("Receipts show what Keelbay returned. Each assignee reports what they used.")}</p>
    ${audit.attempts
      .map((a) => {
        const step = attempts.get(a.id);
        const used = new Set(a.consumption?.resources);
        const number = step ? (numbers.get(step.stepId) ?? 0) + 1 : 0;
        if (step) numbers.set(step.stepId, number);
        const label = step
          ? memberName(step.assignee.sessionId, step.assignee.epoch) + " · " + step.stepId + " · " + tr("Attempt") + " " + number + " · r" + step.revision
          : tr("Attempt");
        const inputs = !a.inputs.length
          ? tr("No bound inputs")
          : a.consumption
            ? language() === "zh-CN" ? `已声明使用 ${a.consumption.refs.length}/${a.inputs.length} 项输入` : a.consumption.refs.length + " of " + a.inputs.length + (a.inputs.length === 1 ? " input declared" : " inputs declared")
            : tr("Awaiting usage declaration");
        return `<section class="work-usage">
        <strong>${html(label)}</strong>
        ${a.agent ? `<small>${html(a.agent.name ?? tr("Agent"))} · ${tr("Version")} ${a.agent.revision}</small>` : ""}
        <small>${inputs}</small>
        ${step?.items && step.reviewGap
          ? `<details data-prior-gap><summary class="input-concern">${tr("Review incomplete")}</summary><small>${html(step.reviewGap)}</small></details>` : ""}
        ${checkedContent(a, step)}
        ${inputHistory(a, step)}
        ${
          a.supplied.length
            ? `<details data-work-resources><summary>${language() === "zh-CN" ? `指导材料 · 已供给 ${a.supplied.length} 项 · 已声明 ${used.size} 项` : `Guidance · ${a.supplied.length} supplied · ${used.size} declared`}</summary>
          ${a.supplied.map((v) => {
            const method = a.checks?.findIndex((check) => check.version === v) ?? -1;
            const prefix = methodPrefix(a, method);
            const coverage = a.originals?.find((row) => row.version === v)?.coverage;
            const label = coverage && {
              unknown: tr("Original coverage unknown"),
              none: tr("Original not opened"),
              partial: tr("Part of original returned"),
              complete: tr("Full original returned"),
            }[coverage];
            return `<small>${prefix}${used.has(v) ? tr("Declared") : tr("Supply only")} · ${label ? label + " · " : ""}${html(v)}</small>`;
          }).join("")}</details>`
            : ""
        }
        <details><summary>${tr("Attempt and input references")}</summary><small>${html(a.id)}</small>
          ${step ? `<small>${tr("Assigned to")} · ${html(step.assignee.sessionId)} · ${tr("Binding")} ${step.assignee.epoch}</small>` : ""}
          ${a.inputs.map((ref) => `<small>${html(ref)}</small>`).join("")}</details>
      </section>`;
      })
      .join("")}
    <details data-work-reads><summary>${tr("Read receipts")}</summary></details>`;
}
function receiptRows(w: Work, reads: Audit["reads"]) {
  const labels = new Map(
    w.attempts.flatMap((a) => (a.items ?? []).map((i) => [i.ref, a.stepId + " / " + i.name] as const)),
  );
  return reads
    .map(
      (r) => `<details class="work-receipt">
    <summary>${html(memberName(r.actor, r.epoch))} · ${html(labels.get(r.ref) ?? tr("Original"))}<small>${html(r.via)} · ${r.start}–${r.end} ${language() === "zh-CN" ? "/" : "of"} ${r.total} ${tr("bytes")}</small></summary>
    <small>${html(r.at)}</small><small>${tr("Reader")} · ${html(r.actor)} · ${tr("Binding")} ${r.epoch}</small><small>${r.attemptId ? tr("Attempt") + " · " + html(r.attemptId) : tr("Before dispatch")}</small><small>${html(r.ref)}</small><small>SHA-256 · ${html(r.hash)}</small>
   </details>`,
    )
    .join("");
}

/** Receipt filters apply on the server to the historical assignee and binding.
 * Loading details never fetches a work result or mutates the read ledger. */
export async function showWorkEvidence(work: Work, out: HTMLElement, value: string) {
  const page: { after?: number; assigneeAttemptId?: string } = value ? JSON.parse(value) : {};
  const { assigneeAttemptId, after } = page;
  const audit = await api.tool<Audit>("work_evidence", { workId: work.workId, after, assigneeAttemptId });
  const dlg = out.closest("dialog");
  if (!out.isConnected || (dlg && !dlg.open)) return;
  if (!value) out.innerHTML = usageHistory(work, audit);
  const receipts = out.querySelector<HTMLElement>(assigneeAttemptId
    ? `[data-assignee-reads="${CSS.escape(assigneeAttemptId)}"]` : "[data-work-reads]");
  if (!receipts) return;
  receipts.querySelector("[data-work=receipts]")?.remove();
  const rows = receiptRows(work, audit.reads);
  const next = audit.nextAfter === null ? "" : button("receipts", tr("Show more"), false,
    JSON.stringify({ after: audit.nextAfter, assigneeAttemptId }));
  receipts.insertAdjacentHTML("beforeend", (rows || (after ? "" : `<small>${tr("No matching receipts.")}</small>`)) + next);
}
