import type { NativeEvent } from "@keelbay/core";
import type { ChatRow } from "./timeline-rows.js";
import { escapeHtml, formatBytes, richText, timeLabel } from "./format.js";
import { tr } from "./locale.js";
import { model, session, ui } from "./state.js";

const correlationLabels = () => ({
  exact: tr("From Keelbay · confirmed"),
  inferred: tr("Inferred link"),
  unknown: tr("Origin unconfirmed"),
});

function nativeEventRow(e: NativeEvent, showLink: boolean): ChatRow | undefined {
  const at = timeLabel(Date.parse(e.nativeTime));
  if (e.kind === "turn_started" || e.kind === "turn_completed")
    return { html: `<div class="native-turn"><span>${e.kind === "turn_started" ? tr("Turn started") : tr("Turn ended")} · ${at}</span></div>` };
  if (e.kind === "turn_failed")
    return { html: `<div class="native-turn failed"><span>${tr("Turn failed")} · ${at}${e.text ? ` · ${escapeHtml(e.text.slice(0, 160))}` : ""}</span></div>` };
  const input = e.kind === "input";
  if (input && !e.text)
    return { html: `<div class="native-turn"><span>${tr("Input without recorded text")} · ${at}</span></div>` };
  const headline = input ? inputHeadline(e) : e.text;
  const full = input && (headline !== e.text || e.correlation === "exact")
    ? `<details><summary>${e.clipped?tr("Partial input"):tr("Recorded input")} · ${formatBytes(new TextEncoder().encode(e.text).length)}</summary><pre data-recorded-input></pre></details>`
    : "";
  const shown = cleanNativeBody(headline);
  // Pure host chrome (companion page XML, etc.) — don't clutter the record with empty shells.
  if (!shown.trim() && !full) return;
  // The raw input and long excerpts must never pass through HTML parsing.
  const literal = shown.length > 600 || shown.includes("\0") ? shown : undefined;
  const body = shown.length > 600
    ? `<details><summary>${escapeHtml(shown.slice(0, 240).replaceAll("\0", "␀"))}…</summary><pre data-literal></pre></details>`
    : literal !== undefined ? '<pre class="native-body" data-literal></pre>' : `<div class="native-body">${richText(shown)}</div>`;
  const link = showLink && e.correlatedMessageId ? `<button data-message="${escapeHtml(e.correlatedMessageId)}">${tr("View linked message")}</button>` : "";
  const html = `<article class="native-event ${e.kind} ${e.correlation}"><header><b>${input ? tr("Input") : e.phase === "commentary" ? tr("Progress") : tr("Output")}</b>${input || e.correlation === "inferred" ? `<span class="corr ${e.correlation}">${correlationLabels()[e.correlation]}</span>` : ""}${e.clipped?`<span>${tr("Shortened")}</span>`:""}<time>${at}</time>${link}</header>${body}${full}</article>`;
  return { html, literal, recordedInput: full ? e.text : undefined };
}

/** Defense-in-depth: strip provider chrome already stored before cleanHostMarkup existed.
 *  Pure-chrome bodies become empty so the renderer can skip them — never fall back to the raw XML. */
function cleanNativeBody(text: string) {
  return text
    .replace(
      /<(oai-mem-citation|rollout_ids|mem_citation|citation|external_codex_apps_[a-z0-9_]+)\b[^>]*>[\s\S]*?(<\/\1>|$)|<\/?(?:oai-mem-citation|rollout_ids|external_codex_apps_[a-z0-9_]+)\b[^>]*>/gi,
      " ",
    )
    .replace(/<(ide_[a-z_]+|system-reminder|pasted_content)\b[^>]*>[\s\S]*?(<\/\1>|$)/g, " ")
    .replace(/\n{2,}/g, "\n")
    .replace(/[^\S\n]{2,}/g, " ")
    .trim();
}

/** What the input said in the user's words: the Keelbay message it carries, not the rule layers around it. */
function inputHeadline(e: NativeEvent) {
  if (e.correlation !== "exact") return e.text;
  const message = model().messages.find(m => m.id === e.correlatedMessageId);
  const submitted = model().deliveries.find(d => d.id === e.correlatedDeliveryId);
  // A later edit is not evidence of the text supplied to the host.
  if (message && submitted?.messageRevision === message.revision && message.text && e.text.includes(message.text))
    return message.text;
  const marker = /\[(?:Original message|原始消息) · v\d+ · [^\]\s]+\]\n/.exec(e.text);
  if (!marker) return e.text;
  return e.text.slice(marker.index + marker[0].length).split(/\n\n\[(?:Artifacts|How to reply|产物引用|回复方式)\]/)[0]!;
}

export function nativeEventRows(events: readonly NativeEvent[], showLink: boolean) {
  const rows = new Map<string, ChatRow>();
  for (const event of events) {
    const row = nativeEventRow(event, showLink);
    if (row) rows.set("native:" + event.id, row);
  }
  return rows;
}

/** The session's own transcript as read back: what it really received and said, and how sure the link is. */
export function nativeRows(sessionId: string) {
  const target = session(sessionId)!;
  const record = ui.native.get(sessionId);
  const rows = nativeEventRows(target.adapterId && record ? record.events : [], true);
  if (rows.size) return rows;
  const label = !target.adapterId ? tr("No session record to read back")
    : !record ? tr("Reading its native record…")
    : record.checkpoint?.error ? tr("No entries available") : tr("No entries imported yet");
  const help = !target.adapterId
    ? tr("This session gets messages through an inbox and fetches them over MCP. Whether it read them shows under each message.")
    : record ? tr("Only entries available in the session record appear here.") : "";
  rows.set("empty", { html: `<div class="empty-state chat-empty"><b>${label}</b><span>${help}</span></div>` });
  return rows;
}
