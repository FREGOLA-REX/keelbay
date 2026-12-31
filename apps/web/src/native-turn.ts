import type { NativeEvent } from "@keelbay/core";
import { api } from "./api.js";
import { escapeHtml } from "./format.js";
import { tr } from "./locale.js";
import { nativeEventRows } from "./native-rows.js";
import { nativeStatus } from "./native-status.js";
import { $, model, session, ui, type VDelivery } from "./state.js";
import { updateRows } from "./timeline-rows.js";
import "./native-turn.css";

function available(d: VDelivery) {
  const recipient = session(d.recipient);
  return d.confirmed?.nativeMessageId && recipient?.adapterId && recipient.bindingEpoch === d.bindingEpoch;
}

export function nativeTurnButton(d: VDelivery, compact = false) {
  if (!available(d)) return "";
  const target = session(d.recipient)!;
  const label = tr("View native turn");
  return `<button type="button" class="${compact ? "turn-link" : "wide-button"}" data-native-turn="${escapeHtml(d.id)}"
    aria-haspopup="dialog" aria-label="${label} · @${escapeHtml(target.alias)}">${label}</button>`;
}

type Selection = {
  delivery: VDelivery;
  instance?: string;
  version?: string;
  position?: number;
  events: NativeEvent[];
  more: boolean;
  loading: boolean;
  mode: "live" | "offer" | "saved";
  unavailable: boolean;
};
let selected: Selection | undefined;
const dialog = () => $<HTMLDialogElement>("nativeTurnDialog");

function clear() {
  selected = undefined;
  $("turnMore").onclick = null;
  $("turnEntries").replaceChildren();
  for (const id of ["turnRecipient", "turnCoverage", "turnState"]) $(id).textContent = "";
}

function current(view: Selection) {
  const target = session(view.delivery.recipient);
  return ui.connected && ui.snapshot?.cursor?.instance === view.instance && available(view.delivery) &&
    target?.checkpoint?.version === view.version ? target : undefined;
}

function paint(view: Selection, follow = false) {
  const target = current(view);
  if (!target) {
    dialog().close();
    clear();
    return;
  }
  const cp = target.checkpoint;
  const status = nativeStatus(cp);
  $("turnRecipient").textContent = `${target.provider} · @${target.alias} · v${view.delivery.messageRevision}`;
  const changed = view.mode !== "live";
  $("turnCoverage").textContent = changed ? tr("Source changed") : [status.label, status.detail].filter(Boolean).join(" · ");
  $("turnCoverage").classList.toggle("gap", changed || status.warning);
  const rows = $("turnEntries");
  updateRows(rows, nativeEventRows(view.events, false), false, follow);
  const finished = view.events.at(-1)?.kind.startsWith("turn_");
  const more = $<HTMLButtonElement>("turnMore");
  more.hidden = !!finished || (view.mode === "saved" && !view.more && !view.unavailable);
  more.disabled = view.loading;
  more.textContent = view.mode === "offer" ? tr("View saved turn") : view.more ? tr("Show later entries") : tr("Refresh");
  const hasAnswer = view.events.some(e => e.kind === "output" && e.phase !== "commentary" && e.text.trim());
  const gapAfterInput = (cp?.gaps ?? 0) > (view.events[0]?.sourceGapsAtInput ?? 0);
  $("turnState").textContent = view.unavailable ? tr("This turn is unavailable. Check the original session.")
    : view.loading ? tr("Loading…")
    : view.mode === "offer" ? tr("The session record changed. You can inspect the earlier record for this delivery.")
    : view.more ? tr("More entries in this turn")
    : view.mode === "saved" ? tr("Saved observations only. Newer entries are excluded.")
    : hasAnswer ? ""
    : gapAfterInput ? tr("Some entries after this input could not be read. Check the original session for a reply.")
    : tr("No answer recorded for this input yet.");
}

// A page can finish after closing, switching recipients, restarting or
// replacing a transcript. A rejected response must also drop private text.
async function read(view: Selection, manual: boolean) {
  const target = current(view);
  if (!target || view.loading) return;
  view.loading = true;
  view.position = target.checkpoint?.cursor;
  const after = view.events.at(-1)?.id;
  const box = $("turnEntries");
  const oldHeight = box.scrollHeight;
  const focusMore = manual && document.activeElement === $("turnMore");
  paint(view);
  try {
    const saved = view.mode === "saved" || (manual && view.mode === "offer");
    const page = await api.nativeTurn(view.delivery.id, saved, after);
    if (selected !== view || !dialog().open || !current(view)) return;
    const { input } = page;
    if (input.correlatedDeliveryId !== view.delivery.id || input.sessionId !== target.id ||
        (input.bindingEpoch ?? 1) !== target.bindingEpoch || page.previousSource !== saved ||
        (input.sourceVersion !== view.version) !== saved ||
        (after && input.id !== view.events[0]?.id)) throw Error("turn_changed");
    if (!after) view.events.push(input);
    view.events.push(...page.events);
    view.mode = saved ? "saved" : "live";
    view.more = page.more;
    view.unavailable = false;
  } catch (error) {
    if (selected !== view || !dialog().open) return;
    if (error instanceof Error && error.message === "native_source_changed") {
      view.mode = "offer";
      view.unavailable = false;
    } else view.unavailable = true;
    view.events = [];
    view.more = false;
  } finally {
    if (selected === view && dialog().open) {
      view.loading = false;
      const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
      paint(view, !!after && !manual && atBottom);
      if (manual && after && box.scrollHeight > oldHeight) box.scrollTop = oldHeight - 28;
      if (focusMore) box.focus({ preventScroll: true });
      syncNativeTurn();
    }
  }
}

export function openNativeTurn(id: string) {
  const state = model();
  const d = state.deliveries.find(item => item.id === id) ?? state.inspection?.deliveries.find(item => item.id === id);
  if (!d || !available(d)) return;
  const panel = dialog();
  clear();
  const view: Selection = {
    delivery: d, instance: ui.snapshot?.cursor?.instance, version: session(d.recipient)?.checkpoint?.version,
    events: [], mode: "live", more: false, loading: false, unavailable: false,
  };
  selected = view;
  panel.oncancel = clear;
  panel.querySelector("form")!.onsubmit = clear;
  panel.onclose = () => { if (!panel.open) clear(); };
  $("turnMore").onclick = () => void read(view, true);
  panel.showModal();
  void read(view, false);
}

export function syncNativeTurn() {
  const view = selected;
  if (!view || !dialog().open) return;
  const target = current(view);
  if (target && view.mode === "live" && !view.more && !view.loading && !view.events.at(-1)?.kind.startsWith("turn_") &&
      target.checkpoint?.cursor !== view.position) void read(view, false);
  else paint(view);
}
