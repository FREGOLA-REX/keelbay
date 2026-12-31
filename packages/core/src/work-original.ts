import type { Message } from "./types.js";

export const WORK_SOURCE_LIMIT = 12;

export function workMessageText(message: Pick<Message, "parts">) {
  const text = message.parts.flatMap(p => "text" in p ? [p.text] : []).join("\n");
  return text.length <= 8000 ? text : "";
}

// The room work and release directories both continue from the last
// returned ID when the page is full.
export const WORK_ROOM_PAGE_SIZE = 20;

/** Only an upstream step's output can be selected or disputed. A shared
 * publication can have the same name and bytes but is supporting material. */
export function isStepOutput(item: { ref: string }) {
  return item.ref.startsWith("output:");
}

/** Canonical bytes of an inline work result before UTF-8 encoding.
 * A report includes both the supplied description and the structured log.
 * For file-backed items the original is the file, never its description. */
export function inlineBody(item: { text: string; report?: object }) {
  return item.report ? JSON.stringify({ text: item.text, report: item.report }) : item.text;
}
