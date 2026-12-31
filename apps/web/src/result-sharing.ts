import { language, tr } from "./locale.js";
import { button, candidateLabel, resultStatuses } from "./work-controls.js";
import "./result-sharing.css";
import { accessHistory, bindAccessHistory } from "./access-history.js";
import { api } from "./api.js";
import { escapeHtml as h } from "./format.js";
import { model, session } from "./state.js";
import { inlineBody } from "@keelbay/core";
import { fileActions } from "./work-files.js";
import { appendOriginal } from "./original-text.js";
import type { Evidence, Work } from "./work-model.js";

type Release = {
  releaseId: string;
  roomId: string;
  status: keyof typeof resultStatuses;
  ref: string;
  readers: string[];
  availableReaders: string[];
  workRevision: number;
  supportPrevious: boolean;
  affected: { workId: string; stepId: string }[];
};
type Choice = {
  workId: string;
  acceptanceId: string;
  ref: string;
  roomId: string;
  readers: string[];
  supportPrevious: boolean;
};
// Prefer wrapping between fields, before the browser has to break a long
// token. Keep the exact original text, including large numbers and CRLF.
function renderExcerpt(el: HTMLElement, text: string) {
  const content = document.createDocumentFragment();
  for (const part of text.split(/(?<=[,;:])(?=[^\d\s,;:])/u)) {
    if (content.lastChild) content.append(document.createElement("wbr"));
    appendOriginal(content, part);
  }
  el.replaceChildren(content);
}

// Human consent follows the selected output, even when the producer
// uses one filename and description for multiple versions.
function resultLabel(w: Work, item: Evidence, includeChoice = true) {
  const index = w.steps.findIndex(s => s.attempt?.items?.some(i => i.ref === item.ref));
  const prefix = w.steps.length > 1 && index >= 0 ? tr("Step ") + (index + 1) + " · " : "";
  const choice = w.candidateChoices?.[item.ref];
  return (choice && includeChoice ? candidateLabel[choice] + " · " : "") + prefix + item.name + (item.file ? " · v" + item.file.version : "");
}

function renderResult(el: HTMLElement, w: Work, item: Evidence, confirming = false) {
  const excerpt = document.createElement("div");
  excerpt.className = "share-excerpt";
  renderExcerpt(excerpt, item.file ? item.text : inlineBody(item));
  el.replaceChildren(excerpt);
  const choice = w.candidateChoices?.[item.ref];
  if (choice) {
    const status = document.createElement("strong");
    status.textContent = candidateLabel[choice];
    el.prepend(status);
  }
  if (!item.file) return;
  const info = document.createElement("small");
  const detail = confirming ? resultLabel(w, item) : item.file.name;
  info.textContent = `${detail} · ${item.file.byteSize.toLocaleString(language())} ${tr("bytes")}`;
  el.prepend(info);
  el.insertAdjacentHTML("beforeend", fileActions(item, !!w.pendingOriginals?.includes(item.ref), true));
}

const label = (id: string) => session(id)?.name ?? tr("Former member");
const participant = (id: string) => label(id) + (session(id) ? " · @" + session(id)!.alias : "");
const roomName = (id: string) => model().rooms.find((r) => r.id === id)?.label ?? tr("Former room");
// The owner chooses scope, never workflow topology. Keep the exact reviewed
// selection, including its server-verified member generations, until consent.
export function resultSharing(body: HTMLElement, openWork: (roomId: string, id: string) => void) {
  bindAccessHistory(body, openWork);
  let pending: (Choice & { preview: string; idempotencyKey: string; fromConfirmAndShare?: boolean }) | undefined;
  const shareErrorText = (raw: string) => {
    const map: Record<string, string> = {
      release_audience_denied: tr("Some readers lack access to the source. Choose authorized members."),
      preview_changed: tr("Access changed. Review the current readers again before sharing."),
      already_shared: tr("These members already have this version. Reopen Result access to review it."),
      accepted_output_unavailable: tr("The selected version is no longer accepted. Reopen this work."),
      not_active_member: tr("Some readers lack access to the source. Choose authorized members."),
    };
    return map[raw] ?? raw;
  };
  function renderConfirmedNotShared(w: Work, reason: string) {
    pending = undefined;
    body.innerHTML = `<div class="work-row">${button("open", tr("← Work"), false, w.workId)}</div>
      <section class="decision-warning" role="alert" data-confirmed-not-shared>
        <strong>${tr("Confirmed, not shared")}</strong>
        <p>${tr("Formal acceptance is committed for this version, but sharing did not complete. Nothing was shared and no automatic retry was performed.")}</p>
        <p>${h(shareErrorText(reason))}</p>
        ${w.accepted ? `<small>${tr("Accepted")} · ${h(w.accepted.note)}</small>` : ""}
        <div class="work-row">${button("results", tr("Review readers again"), false, w.workId)}${button("open", tr("← Work"), false, w.workId)}</div>
      </section>`;
  }
  async function show(w: Work, roomId: string, notice = "") {
    pending = undefined;
    const rows = await api.tool<Release[]>("work_releases", { workId: w.workId });
    const active = rows.filter((r) => r.status !== "withdrawn");
    const current = w.accepted ? w.steps.flatMap((s) => s.attempt?.items ?? []) : [];
    // A reviewer selection can still disagree with the owner. Require
    // explicit consent to the precise original, including for old teams.
    const team = w.rule?.module === "team";
    const targets = model().rooms.filter((r) => r.members.some((id) => session(id)?.enabled));
    const section = (r: Release) => {
      const count = new Set(r.affected.map((a) => a.workId)).size;
      return `<article class="result-access">
      <strong>${h(roomName(r.roomId))}</strong>
      <small>${tr("Revision")} ${r.workRevision} · ${h(r.ref.split("/").at(-1))} · ${h(language() === "zh-CN" ? resultStatuses[r.status] : r.status)}</small>
      <p>${r.readers.map((id) => h(participant(id)) + (r.status !== "withdrawn" && !r.availableReaders.includes(id) ? language() === "zh-CN" ? "（不可用）" : " (unavailable)" : "")).join("<br>")}</p>
      <small>${r.supportPrevious ? tr("Available for historical checks") : tr("Current version only")} · ${language() === "zh-CN" ? `有 ${count} 项工作依赖此版本` : count === 1 ? "1 dependent work item" : count + " dependent work items"}</small>
      ${accessHistory("release", r.releaseId)}
      ${r.status !== "withdrawn" ? button("withdraw-result", tr("Stop sharing"), false, r.releaseId) : ""}</article>`;
    };
    body.innerHTML = `<div class="work-row">${button("open", tr("← Work"), false, w.workId)}</div>
     ${notice ? `<p class="share-confirm" role="status">${h(notice)}</p>` : ""}
     ${active.length ? `<h3>${tr("Shared access")}</h3>${active.map(section).join("")}` : ""}
     ${
       current.length && targets.length
         ? `<details class="result-options" data-decision="${h(w.accepted!.id)}" data-status="active" data-work-id="${h(w.workId)}" ${active.length ? "" : "open"}><summary>${tr("Share an accepted result")}</summary>
     <form class="result-share" id="shareResult">
     <div data-edit>
     <p>${tr("Only the selected result will be available for reuse. Other work details stay private.")}</p>
     ${team ? `<p>${tr("Acceptance covers the review. Check the selection before sharing an original.")}</p>` : ""}
     <label>${tr("Result")}<select name="result" required>${team ? `<option value="">${tr("Choose a result to share")}</option>` : ""}${current.map((item, n) => `<option value="${n}">${h(resultLabel(w, item) + (item.file ? " · " + item.file.name : ""))}</option>`).join("")}</select></label>
     <div data-selection></div>
     <label>${tr("Room")}<select name="destination">${targets.map((r) => `<option value="${h(r.id)}" ${r.id === roomId ? "selected" : ""}>${h(r.label)}</option>`).join("")}</select></label>
     <fieldset><legend>${tr("Who can use it?")}</legend><small>${tr("Include the coordinator and anyone who needs this input.")}</small><div data-readers></div></fieldset>
     <label><input type="checkbox" name="keep"> ${tr("Allow checks against this version after a newer revision")}</label>
     <button type="submit" class="button secondary">${tr("Review access")}</button>
     </div><div data-confirm aria-live="polite"></div>
     </form></details>`
         : ""
     }
     ${
       rows.length !== active.length
         ? `<details><summary>${tr("Past access")}</summary>${rows
             .filter((r) => r.status === "withdrawn")
             .map(section)
             .join("")}</details>`
         : ""
     }
     ${!rows.length && (!targets.length || !current.length) ? `<p>${tr("No accepted result is available to share with these rooms.")}</p>` : ""}`;
    const form = body.querySelector<HTMLFormElement>("#shareResult");
    if (!form) return;
    const update = (reset: boolean) => {
      pending = undefined;
      form.querySelector<HTMLElement>("[data-edit]")!.hidden = false;
      form.querySelector("[data-confirm]")!.replaceChildren();
      const data = new FormData(form),
        item = data.get("result") ? current[Number(data.get("result"))] : undefined;
      const target = targets.find((r) => r.id === data.get("destination"))!;
      const preview = form.querySelector<HTMLElement>("[data-selection]")!;
      if (item) renderResult(preview, w, item);
      else preview.replaceChildren();
      if (reset)
        form.querySelector("[data-readers]")!.innerHTML = target.members
          .filter((id) => session(id)?.enabled)
          .map(
            (id) =>
              `<label><input type="checkbox" name="reader" value="${h(id)}"> ${h(label(id))} · <span class="handle-token" dir="ltr">@${h(session(id)?.alias)}</span></label>`,
          )
          .join("");
      form.querySelector<HTMLButtonElement>('[type="submit"]')!.disabled = !item || !form.querySelector("[name=reader]:checked");
    };
    form.onchange = (e) => update((e.target as HTMLInputElement).name === "destination");
    update(true);
  }
  async function preview(w: Work, form: HTMLFormElement, data: FormData) {
    pending = undefined;
    if (!data.get("result")) throw Error(tr("Choose a result to share"));
    const item = w.steps.flatMap((s) => s.attempt?.items ?? [])[Number(data.get("result"))];
    if (!w.accepted || !item) throw Error(tr("Reopen this work to check the latest decision."));
    const selection: Choice = {
      workId: w.workId,
      acceptanceId: w.accepted.id,
      ref: item.ref,
      roomId: String(data.get("destination")),
      readers: data.getAll("reader").map(String),
      supportPrevious: data.has("keep"),
    };
    const result = await api.tool<{ preview: string; hash: string }>("work_publish_preview", selection);
    const hostDialog = form.closest("dialog");
    if (!form.isConnected || (hostDialog && !hostDialog.open) || form.closest("[hidden]")) return;
    if (result.hash !== item.contentHash) throw Error(tr("The result has changed. Review it again."));
    pending = { ...selection, preview: result.preview, idempotencyKey: crypto.randomUUID() };
    const el = form.querySelector<HTMLElement>("[data-confirm]")!;
    form.querySelector<HTMLElement>("[data-edit]")!.hidden = true;
    el.innerHTML = `<div class="share-confirm"><strong>${language() === "zh-CN" ? `在“${h(roomName(selection.roomId))}”中共享“${h(item.file?.name ?? resultLabel(w, item, false))}”吗？` : `Share ${h(item.file?.name ?? resultLabel(w, item, false))} in ${h(roomName(selection.roomId))}?`}</strong>
    <div data-selection></div>
    <small>${tr("Only these members can reuse the result")}</small>
    <p>${selection.readers.map((id) => h(participant(id))).join("<br>")}</p>
    <small>${selection.supportPrevious ? tr("This version will remain available for historical checks.") : tr("Access ends when this version is superseded.")} ${tr("No messages will be sent.")}</small>
    <div class="work-row"><button type="button" class="button secondary" data-edit-access>${tr("Edit")}</button>
    ${button("confirm-result", tr("Share result"), true, w.workId)}</div></div>`;
    renderResult(el.querySelector<HTMLElement>("[data-selection]")!, w, item, true);
    el.querySelector<HTMLButtonElement>("[data-edit-access]")!.onclick = () => {
      pending = undefined;
      el.replaceChildren();
      form.querySelector<HTMLElement>("[data-edit]")!.hidden = false;
      form.querySelector<HTMLSelectElement>("[name=result]")!.focus();
    };
    el.scrollIntoView({ block: "nearest" });
  }
  async function showConfirmAndShare(w: Work, roomId: string) {
    pending = undefined;
    const current = w.steps.flatMap((s) => s.attempt?.items ?? []);
    const team = w.rule?.module === "team";
    const targets = model().rooms.filter((r) => r.members.some((id) => session(id)?.enabled));
    body.innerHTML = `<div class="work-row">${button("open", tr("← Work"), false, w.workId)}</div>
      ${
        current.length && targets.length
          ? `<form class="result-share work-step" id="confirmAndShareForm">
      <div data-edit>
        <strong>${tr("Confirm and share")}</strong>
        <p>${tr("Step 1 records a formal acceptance for this version. Step 2 reviews and shares only the selected result with the chosen readers.")}</p>
        <label>${tr("Result")}<select name="result" required>${team ? `<option value="">${tr("Choose a result to share")}</option>` : ""}${current.map((item, n) => `<option value="${n}">${h(resultLabel(w, item) + (item.file ? " · " + item.file.name : ""))}</option>`).join("")}</select></label>
        <div data-selection></div>
        <label>${tr("Room")}<select name="destination">${targets.map((r) => `<option value="${h(r.id)}" ${r.id === roomId ? "selected" : ""}>${h(r.label)}</option>`).join("")}</select></label>
        <fieldset><legend>${tr("Who can use it?")}</legend><small>${tr("Include the coordinator and anyone who needs this input.")}</small><div data-readers></div></fieldset>
        <label><input type="checkbox" name="keep"> ${tr("Allow checks against this version after a newer revision")}</label>
        <label>${tr("Decision note")}<textarea id="confirmShareNote" name="note" rows="2" required maxlength="2048" placeholder="${tr("Evidence, limitations or reason")}"></textarea></label>
        <button type="submit" class="button primary">${tr("Confirm and review share")}</button>
      </div><div data-confirm aria-live="polite"></div>
      </form>`
          : `<p>${tr("No accepted result is available to share with these rooms.")}</p>`
      }`;
    const form = body.querySelector<HTMLFormElement>("#confirmAndShareForm");
    if (!form) return;
    const update = (reset: boolean) => {
      pending = undefined;
      form.querySelector<HTMLElement>("[data-edit]")!.hidden = false;
      form.querySelector("[data-confirm]")!.replaceChildren();
      const data = new FormData(form),
        item = data.get("result") ? current[Number(data.get("result"))] : undefined;
      const target = targets.find((r) => r.id === data.get("destination"))!;
      const previewEl = form.querySelector<HTMLElement>("[data-selection]")!;
      if (item) renderResult(previewEl, w, item);
      else previewEl.replaceChildren();
      if (reset)
        form.querySelector("[data-readers]")!.innerHTML = target.members
          .filter((id) => session(id)?.enabled)
          .map(
            (id) =>
              `<label><input type="checkbox" name="reader" value="${h(id)}"> ${h(label(id))} · <span class="handle-token" dir="ltr">@${h(session(id)?.alias)}</span></label>`,
          )
          .join("");
      const noteOk = Boolean(form.querySelector<HTMLTextAreaElement>("#confirmShareNote")?.value.trim());
      form.querySelector<HTMLButtonElement>('[type="submit"]')!.disabled =
        !item || !form.querySelector("[name=reader]:checked") || !noteOk;
    };
    form.onchange = (e) => update((e.target as HTMLInputElement).name === "destination");
    form.oninput = () => update(false);
    update(true);
  }
  async function confirmAndShareStep1(
    w: Work,
    form: HTMLFormElement,
    data: FormData,
    onAccepted: (fresh: Work) => void,
  ) {
    pending = undefined;
    if (!w.selection) throw Error(tr("Reopen the work before deciding."));
    const note = String(data.get("note") ?? "").trim();
    if (!note) throw Error(tr("Add a review or decision note first."));
    if (!data.get("result")) throw Error(tr("Choose a result to share"));
    const item = w.steps.flatMap((s) => s.attempt?.items ?? [])[Number(data.get("result"))];
    if (!item) throw Error(tr("Reopen this work to check the latest decision."));
    const readers = data.getAll("reader").map(String);
    if (!readers.length) throw Error(tr("Review the current readers first."));
    // Step 1: commit formal acceptance (errors here abort before any share step)
    const acceptedRes = await api.tool<{ acceptanceId?: string }>("work_accept", {
      workId: w.workId,
      expectedRevision: w.revision,
      selection: w.selection,
      note,
    });
    const fresh = await api.tool<Work>("work_get", { workId: w.workId });
    onAccepted(fresh);
    const acceptanceId = acceptedRes.acceptanceId ?? fresh.accepted?.id;
    if (!acceptanceId) throw Error(tr("Reopen this work to check the latest decision."));
    const selection: Choice = {
      workId: fresh.workId,
      acceptanceId,
      ref: item.ref,
      roomId: String(data.get("destination")),
      readers,
      supportPrevious: data.has("keep"),
    };
    // Step 2 preview: if audience or access changed mid-step, keep acceptance committed and NEVER retry
    let result: { preview: string; hash: string };
    try {
      result = await api.tool<{ preview: string; hash: string }>("work_publish_preview", selection);
    } catch (e) {
      renderConfirmedNotShared(fresh, e instanceof Error ? e.message : String(e));
      return;
    }
    const hostDialog = form.closest("dialog");
    if (!form.isConnected || (hostDialog && !hostDialog.open) || form.closest("[hidden]")) return;
    if (result.hash !== item.contentHash) {
      renderConfirmedNotShared(fresh, tr("The result has changed. Review it again."));
      return;
    }
    pending = { ...selection, preview: result.preview, idempotencyKey: crypto.randomUUID(), fromConfirmAndShare: true };
    const el = form.querySelector<HTMLElement>("[data-confirm]")!;
    form.querySelector<HTMLElement>("[data-edit]")!.hidden = true;
    el.innerHTML = `<div class="share-confirm"><strong>${language() === "zh-CN" ? `在“${h(roomName(selection.roomId))}”中共享“${h(item.file?.name ?? resultLabel(fresh, item, false))}”吗？` : `Share ${h(item.file?.name ?? resultLabel(fresh, item, false))} in ${h(roomName(selection.roomId))}?`}</strong>
    <small>${tr("Accepted")} · ${h(note)}</small>
    <div data-selection></div>
    <small>${tr("Only these members can reuse the result")}</small>
    <p>${selection.readers.map((id) => h(participant(id))).join("<br>")}</p>
    <small>${selection.supportPrevious ? tr("This version will remain available for historical checks.") : tr("Access ends when this version is superseded.")} ${tr("No messages will be sent.")}</small>
    <div class="work-row">${button("results", tr("Edit"), false, fresh.workId)}
    ${button("confirm-result", tr("Share result"), true, fresh.workId)}</div></div>`;
    renderResult(el.querySelector<HTMLElement>("[data-selection]")!, fresh, item, true);
    el.scrollIntoView({ block: "nearest" });
  }
  async function publish(w: Work): Promise<boolean> {
    if (!pending || pending.workId !== w.workId) throw Error(tr("Review the current readers first."));
    const { fromConfirmAndShare, ...payload } = pending;
    try {
      await api.tool("work_publish", payload);
      pending = undefined;
      return true;
    } catch (e) {
      if (fromConfirmAndShare) {
        renderConfirmedNotShared(w, e instanceof Error ? e.message : String(e));
        return false;
      }
      throw e;
    }
  }
  return { show, showConfirmAndShare, confirmAndShareStep1, preview, publish };
}
