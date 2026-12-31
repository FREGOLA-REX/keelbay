import type { NativeUsage } from "@keelbay/core";
import { api } from "./api.js";
import { language, tr } from "./locale.js";
import { session, type VSession } from "./state.js";
import { escapeHtml as html } from "./format.js";
import "./native-usage.css";

function seatKey(s: VSession) {
  return JSON.stringify([s.id, s.bindingEpoch, s.nativeResume?.revision ?? 0, language()]);
}

export function usagePanel(id: string, epoch: number) {
  const s = session(id);
  if (!s?.canCheckUsage || s.bindingEpoch !== epoch) return "";
  return `<div class="native-usage" data-usage="${html(seatKey(s))}" data-session-id="${html(id)}">
    <button type="button" class="text-button">${tr("Check current CLI limits")} · ${html(s.provider)}</button>
    <div role="status"></div>
  </div>`;
}

function formatUsage(snapshot: NativeUsage) {
  const locale = language();
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
  const lines = snapshot.windows.map(w => {
    const { minutes, remainingPercent: remaining } = w;
    const name = minutes === 10080 ? tr("Weekly") : minutes % 60 === 0
      ? locale === "zh-CN" ? minutes / 60 + " 小时" : minutes / 60 + " h"
      : locale === "zh-CN" ? minutes + " 分钟" : minutes + " min";
    const fraction = remaining > 0 && remaining < 0.1 ? "<" + percent.format(0.001)
      : remaining < 100 && remaining > 99.9 ? ">" + percent.format(0.999) : percent.format(remaining / 100);
    return locale === "zh-CN"
      ? `${name}额度剩余 ${fraction}\n${date.format(w.resetsAt)} 重置`
      : `${name} · ${fraction} remaining\nResets ${date.format(w.resetsAt)}`;
  });
  return [snapshot.pool + " · " + lines.join("\n"), tr("Checked") + " · " + date.format(snapshot.checkedAt),
    tr("Current CLI account only. This may be a different account and does not establish why a turn stopped.")].join("\n");
}

// No background probes, persistent readings, or account data in the
// shared model. Keep a pending manual check through same-seat refreshes.
export function bindUsage(root: HTMLElement, previous?: HTMLElement | null) {
  for (const panel of root.querySelectorAll<HTMLElement>(".native-usage[data-usage]")) {
    if (previous && previous.dataset.usage === panel.dataset.usage) {
      panel.replaceWith(previous);
      continue;
    }
    const button = panel.querySelector("button")!;
    const status = panel.querySelector<HTMLElement>('[role="status"]')!;
    const current = () => {
      const s = session(panel.dataset.sessionId!);
      return s?.canCheckUsage && seatKey(s) === panel.dataset.usage ? s : undefined;
    };
    button.onclick = async () => {
      const s = current();
      if (!s || button.getAttribute("aria-disabled") === "true") return;
      button.setAttribute("aria-disabled", "true");
      status.textContent = tr("Checking CLI limits…");
      try {
        const data = await api.nativeUsage(s.id, s.bindingEpoch, s.nativeResume?.revision ?? 0);
        if (panel.isConnected && current()) status.textContent = formatUsage(data);
      } catch {
        status.textContent = tr("Could not check limits. Check the native app.");
      } finally {
        if (!current()) status.textContent = tr("Session changed. Reopen the details.");
        button.removeAttribute("aria-disabled");
      }
    };
  }
}
