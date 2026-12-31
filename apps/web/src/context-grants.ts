import { accessHistory } from "./access-history.js";
import { button, statusLabel, when } from "./context-views.js";
import type { Overview } from "./context-model.js";
import { escapeHtml as h } from "./format.js";
import { language, tr } from "./locale.js";
import { ui } from "./state.js";

// Only the active grants tab owns this listener and the expiry timer.
// Status updates never reconstruct an expanded access history.
export function watchGrants({
  body, error, isOpen, currentCatalog, reload, origin, refreshHistory,
}: {
  body: HTMLElement;
  error: HTMLElement;
  isOpen: () => boolean;
  currentCatalog: () => Overview;
  reload: (current: () => boolean) => Promise<void>;
  origin: (id: string) => string;
  refreshHistory: (panel: HTMLDetailsElement) => void;
}) {
  let polling: number | undefined;
  body.innerHTML = `<p>${tr("Review what each reader can access. Revoking access blocks future reads. Copies already taken may remain in other apps.")}</p>
    <p class="work-empty" hidden>${tr("Select records in History to start a handoff.")}</p>`;
  const cards = new Map<string, HTMLElement>();
  const draw = () => {
    const { grants } = currentCatalog();
    body.querySelector<HTMLElement>(".work-empty")!.hidden = !!grants.length;
    const present = new Set(grants.map(g => g.id));
    for (const [id, card] of cards) {
      if (present.has(id)) continue;
      card.remove();
      cards.delete(id);
    }
    // Update the decision on the existing card. Keep the reader's open
    // history, focus and position when another client claims or finishes.
    for (const g of grants) {
      let card = cards.get(g.id);
      if (!card) {
        card = document.createElement("section");
        card.className = "work-step";
        card.innerHTML = `<strong>${h(g.objective)}</strong><small></small>
          <div class="work-row"><span class="work-tag" role="status"></span>${g.oneTime ? tr("One handoff · ") : ""}${g.includeFuture ? tr("Includes future records") : language() === "zh-CN" ? `固定 ${g.count} 条记录` : g.count + " fixed " + (g.count === 1 ? "record" : "records")}
          ${button("revoke", tr("Revoke"), g.id)}</div>
          ${g.allowLearning ? `<small>${tr("Learning allowed")}</small>` : ""}
          ${g.expiresAt ? tr("Expires ") + h(when(g.expiresAt)) : ""}
          ${accessHistory("grant", g.id, g.count)}`;
        body.querySelector(".work-empty")!.after(card);
        cards.set(g.id, card);
      }
      const names = g.sources.map(origin).join(language() === "zh-CN" ? "、" : ", ") + " → " + origin(g.recipient);
      const byline = card.querySelector("small")!;
      if (byline.textContent !== names) byline.textContent = names;
      const state = card.querySelector<HTMLElement>(".work-tag")!;
      if (state.dataset.state === g.state) continue;
      state.dataset.state = g.state;
      state.textContent = statusLabel(g.state);
      // A disabled session can be re-enabled. Keep revocation available
      // for invalidated access so a future reconnect cannot restore it.
      if (["finished", "expired", "revoked"].includes(g.state))
        card.querySelector("button[data-context=revoke]")?.remove();
      const panel = card.querySelector<HTMLDetailsElement>("details.access-history");
      if (panel?.open) refreshHistory(panel);
    }
  };
  draw();
  let loading: symbol | undefined;
  let seen = currentCatalog().eventSeq;
  const current = () => ui.followContext === follow && isOpen();
  const scheduleExpiry = () => {
    clearTimeout(polling);
    let earliest = Infinity;
    for (const g of currentCatalog().grants)
      if (g.expiresAt && (g.state === "active" || g.state === "offered"))
        earliest = Math.min(earliest, Date.parse(g.expiresAt));
    if (Number.isFinite(earliest))
      polling = window.setTimeout(update, Math.min(2147483647, Math.max(50, earliest - Date.now())));
  };
  // A local revoke can finish while an earlier status request is still
  // pending. Only the newest response may update the catalog or the cards.
  const update = async () => {
    if (!current()) return;
    const token = loading = Symbol();
    const latest = () => current() && loading === token;
    try {
      await reload(latest);
      if (!latest()) return;
      seen = currentCatalog().eventSeq;
      draw();
      scheduleExpiry();
    } catch {
      if (!latest()) return;
      error.textContent = tr("Handoff status could not be refreshed. Reopen Handoffs to check current access.");
      return;
    } finally {
      if (loading === token) loading = undefined;
    }
    follow();
  };
  const follow = () => {
    const s = ui.snapshot;
    if (!current() || loading || !s || s.lastEventSeq <= seen) return;
    const changed =
      (s.events[0]?.seq ?? 0) > seen + 1 ||
      s.events.some(
        (e) =>
          e.seq > seen &&
          ((e.eventType === "ModuleChanged" && e.payload.module === "context") ||
            [
              "SessionBindingChanged",
              "SessionUpdated",
              "SessionCommunicationChanged",
              "MembershipChanged",
              "NativeSyncChanged",
            ].includes(e.eventType)),
      );
    seen = s.lastEventSeq;
    if (changed) void update();
  };
  ui.followContext = follow;
  scheduleExpiry();
  follow();
  return {
    refresh: update,
    stop() {
      clearTimeout(polling);
      if (ui.followContext === follow) ui.followContext = undefined;
    },
  };
}
