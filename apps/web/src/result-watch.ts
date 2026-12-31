import { tr } from "./locale.js";
import { $ } from "./state.js";

// Bind the response to the exact DOM nodes that requested it. Unrelated
// events keep reading position, selection and open originals intact.
export function watchResults() {
  const panel = $<HTMLDialogElement>("resultCatalog");
  if (!panel.open) return;
  const cards = [...panel.querySelectorAll<HTMLElement>("[data-result-stamp]")];
  if (!cards.length) return;
  return {
    watch: {
      projectId: panel.dataset.projectId || undefined,
      items: cards.map(({ dataset }) => ({
        workId: dataset.workId!,
        releaseId: dataset.releaseId,
        deliveryId: dataset.deliveryId,
      })),
    },
    sync(stamps?: (string | null)[]) {
      if (!panel.open) return;
      cards.forEach((card, index) => {
        if (!card.isConnected || !card.dataset.resultStamp || card.dataset.resultStamp === stamps?.[index]) return;
        const text = tr("A result changed. Refresh to check the current versions.");
        card.remove();
        const notice = $("resultNotice");
        notice.classList.add("result-changed");
        notice.textContent = text;
        $("nextResults").hidden = true;
      });
    },
  };
}
