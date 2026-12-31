import { countdownText } from "./format.js";

/** Authoritative CJK/macOS IME composition guard (`UX-PRE-01`).
 * Never treat Enter / Arrow / Tab / Escape / shortcut keys during IME composition as actions. */
export function isImeComposing(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

/** Reconcile `<select>` options in place without `innerHTML` replacement (`UX-PRE-02`).
 * Preserves open dropdowns, focus, and selection during high-frequency stream/snapshot refreshes. */
export function syncSelectOptions(
  select: HTMLSelectElement,
  options: ReadonlyArray<{ value: string; label: string }>,
  selectedValue: string,
): void {
  const existing = [...select.options];
  const same =
    existing.length === options.length &&
    existing.every((opt, idx) => opt.value === options[idx]!.value && opt.textContent === options[idx]!.label);
  if (!same) {
    const byValue = new Map<string, HTMLOptionElement>();
    for (const opt of existing) {
      if (!byValue.has(opt.value)) byValue.set(opt.value, opt);
    }
    const desired: HTMLOptionElement[] = [];
    for (const item of options) {
      let opt = byValue.get(item.value);
      if (opt) {
        byValue.delete(item.value);
        if (opt.textContent !== item.label) opt.textContent = item.label;
      } else {
        opt = new Option(item.label, item.value);
      }
      desired.push(opt);
    }
    for (const stale of byValue.values()) stale.remove();
    let cursor: ChildNode | null = select.firstChild;
    for (const opt of desired) {
      if (opt !== cursor) select.insertBefore(opt, cursor);
      cursor = opt.nextSibling;
    }
  }
  if (select.value !== selectedValue) {
    select.value = selectedValue;
  }
}

export type KeyedNodeSpec = {
  key: string;
  create: () => Element;
  update?: (node: Element) => void;
};

type StatePreservingParent = HTMLElement & {
  moveBefore?: (node: Node, child: Node | null) => void;
};

/** Place `node` before `ref` inside `container`, preferring native `moveBefore` when moving an
 * already-connected child so keyboard focus and active CJK IME compositions are NEVER interrupted
 * (`UX-PRE-01`, `UX-PRE-02`, `dom-hygiene`). */
function placeChildBefore(container: HTMLElement, node: Element, ref: Element | null): void {
  if (node === ref) return;
  const parent = container as StatePreservingParent;
  if (node.parentNode === container && typeof parent.moveBefore === "function") {
    try {
      parent.moveBefore(node, ref);
      return;
    } catch {
      // Fallback to standard insertBefore if moveBefore rejects an edge state.
    }
  }
  container.insertBefore(node, ref);
}

/** Fine-grained keyed child reconciliation (`UX-PRE-02` + `dom-hygiene`):
 * keeps existing DOM nodes attached, uses native state-preserving `moveBefore` on reorder, and avoids
 * unnecessarily relocating a subtree containing `document.activeElement` so focus, text selection,
 * active CJK IME compositions, open `<details>`, and scroll anchors survive live refreshes intact. */
export function syncKeyedChildren(container: HTMLElement, specs: readonly KeyedNodeSpec[]): void {
  const existing = new Map<string, Element>();
  const orphan: Element[] = [];
  for (const child of Array.from(container.children)) {
    const key = child.getAttribute("data-dom-key");
    if (key && !existing.has(key)) existing.set(key, child);
    else orphan.push(child);
  }
  const desiredKeys = new Set(specs.map((s) => s.key));
  for (const node of orphan) node.remove();
  for (const [key, node] of existing) {
    if (!desiredKeys.has(key)) {
      node.remove();
      existing.delete(key);
    }
  }
  const ordered: Element[] = [];
  for (const spec of specs) {
    let node = existing.get(spec.key);
    if (!node) {
      node = spec.create();
      node.setAttribute("data-dom-key", spec.key);
    }
    spec.update?.(node);
    ordered.push(node);
  }

  // Short-circuit when DOM order already matches `ordered` (`pg-b3-0918`: 0 redundant childList mutations).
  if (
    container.children.length === ordered.length &&
    ordered.every((el, idx) => container.children[idx] === el)
  ) {
    return;
  }

  // If an existing child holds focus / active IME composition and `moveBefore` is NOT supported,
  // anchor around that child by moving its siblings before/after it instead of relocating the active node.
  const active = typeof document !== "undefined" ? document.activeElement : null;
  const canMoveBefore = typeof (container as StatePreservingParent).moveBefore === "function";
  const focusedIdx =
    !canMoveBefore && active && container.contains(active)
      ? ordered.findIndex((el) => el.parentNode === container && (el === active || el.contains(active)))
      : -1;

  if (focusedIdx >= 0) {
    const anchor = ordered[focusedIdx]!;
    for (let i = 0; i < focusedIdx; i++) {
      placeChildBefore(container, ordered[i]!, anchor);
    }
    let afterAnchor: Element | null = anchor.nextElementSibling;
    for (let i = focusedIdx + 1; i < ordered.length; i++) {
      const item = ordered[i]!;
      if (item !== afterAnchor) placeChildBefore(container, item, afterAnchor);
      afterAnchor = item.nextElementSibling;
    }
    return;
  }

  let cursor: Element | null = container.firstElementChild;
  for (const node of ordered) {
    if (node !== cursor) placeChildBefore(container, node, cursor);
    cursor = node.nextElementSibling;
  }
}

// ── On-demand countdown timer (`UX-PRE-04`, replaces permanent main.ts:644 setInterval) ──

let countdownTimer = 0;
let countdownVisibilityBound = false;

function tickCountdowns() {
  if (typeof document !== "undefined" && document.hidden) {
    stopCountdownTimer();
    return;
  }
  const nodes = document.querySelectorAll<HTMLElement>("[data-countdown]");
  if (!nodes.length) {
    stopCountdownTimer();
    return;
  }
  for (const el of nodes) {
    const next = countdownText(Number(el.dataset.countdown));
    if (el.textContent !== next) el.textContent = next;
  }
}

function stopCountdownTimer() {
  if (countdownTimer) {
    window.clearInterval(countdownTimer);
    countdownTimer = 0;
  }
}

/** Start the 1s countdown interval ONLY when active `[data-countdown]` nodes exist in the DOM,
 * and stop it immediately when none remain or the tab is hidden (0 idle timers, <1 ms/s idle script). */
export function syncCountdownTimer(): void {
  if (typeof document === "undefined") return;
  if (!countdownVisibilityBound) {
    countdownVisibilityBound = true;
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) stopCountdownTimer();
      else syncCountdownTimer();
    });
  }
  const hasAny = Boolean(document.querySelector("[data-countdown]"));
  if (hasAny && !document.hidden) {
    if (!countdownTimer) countdownTimer = window.setInterval(tickCountdowns, 1000);
  } else {
    stopCountdownTimer();
  }
}
