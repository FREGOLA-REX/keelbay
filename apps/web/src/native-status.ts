import { language, tr } from "./locale.js";
import type { NativeSyncCheckpoint } from "@keelbay/core";
import { timeLabel } from "./format.js";

export const turnLimits = () =>
  tr("Text replies only. Chat attachments show file details only. Authorized work inputs can be opened. Local commands and uploads are unavailable.");

export function sourceWarning(clipped?: boolean) {
  return clipped
    ? `<div class="decision-warning" role="note" data-clipped><strong>${tr("Partial record")}</strong> ${tr("Check the full entry in the original app or index its history before relying on it.")}</div>`
    : "";
}

// The transcript is a bounded, locally observed record. Reading it never
// establishes that an app window refreshed or an agent consumed a message.
export function nativeStatus(cp?: NativeSyncCheckpoint | null, hasEarlier = false) {
  if (!cp) return { label: tr("Not synced yet"), warning: false, detail: tr("Waiting for a readable record.") };
  const lines: string[] = [];
  if (cp.error) {
    if (cp.error === "ambiguous_native_identity") lines.push(tr("Multiple matching records"));
    else if (cp.error === "native_identity_changed") lines.push(tr("Session identity changed"));
    else if (/not found|unavailable/.test(cp.error)) lines.push(tr("Record unavailable"));
    else lines.push(tr("Will retry automatically"));
  }
  if (cp.progress === "partial_line") lines.push(tr("Waiting for the next complete entry"));
  if (cp.progress === "more") lines.push(tr("Catching up"));
  if (cp.gaps) lines.push(language() === "zh-CN" ? `${cp.gaps} 行无法读取` : cp.gaps === 1 ? "1 unreadable line" : cp.gaps + " unreadable lines");
  if (cp.clipped) lines.push(language() === "zh-CN" ? `${cp.clipped} 条记录已截短` : cp.clipped === 1 ? "1 shortened entry" : cp.clipped + " shortened entries");
  const recent = cp.recentOnly || hasEarlier;
  const label = cp.error
    ? tr("Read interrupted")
    : cp.progress === "more"
      ? tr("Catching up")
      : cp.progress === "partial_line"
        ? tr("Entry incomplete")
        : cp.gaps
          ? tr("Gaps in record")
          : recent
            ? tr("Recent entries")
            : cp.progress === "complete"
              ? tr("Record imported")
              : tr("Coverage unknown");
  if (recent && label !== tr("Recent entries")) lines.push(tr("Recent entries only"));
  if (cp.lastSuccessAt) lines.push(tr("Last import") + " " + timeLabel(Date.parse(cp.lastSuccessAt)));
  return {
    label,
    warning: !!(cp.error || cp.gaps || cp.progress === "partial_line"),
    detail: lines.filter((s) => s !== label).join(" · "),
  };
}
