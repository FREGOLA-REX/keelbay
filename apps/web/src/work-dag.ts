import { escapeHtml as h } from "./format.js";
import { language } from "./locale.js";
import { assignee } from "./work-controls.js";
import type { Step, Work } from "./work-model.js";
import { progressLabel } from "./work-progress.js";

export type DagEdge = {
  from: string;
  to: string;
  review: boolean;
};

export type DagLayout = {
  layers: Step[][];
  edges: DagEdge[];
  depsByStep: Map<string, string[]>;
  hasParallelLayer: boolean;
};

/**
 * Computes topological execution layers from `work.steps` and `work.rule?.data.edges` (`dag-ui`).
 * Parallel branches (e.g. `T1 -> {T2a, T2b} -> T3 -> T4`) land in the exact same column layer.
 */
export function computeWorkDagLayout(work: Pick<Work, "steps" | "rule">): DagLayout | null {
  if (work.steps.length < 2) return null;
  const byId = new Map(work.steps.map((s) => [s.id, s]));
  const stepOrder = new Map(work.steps.map((s, idx) => [s.id, idx]));
  const depsByStep = new Map<string, string[]>();
  const edges: DagEdge[] = [];
  const seenEdge = new Set<string>();

  for (const s of work.steps) depsByStep.set(s.id, []);

  for (const edge of work.rule?.data?.edges ?? []) {
    if (!byId.has(edge.id)) continue;
    const reviewFrom = new Set(
      (edge.inputs ?? []).filter((input) => Boolean(input.review)).map((input) => input.stepId),
    );
    const parentIds = new Set<string>([
      ...(edge.dependsOn ?? []),
      ...(edge.inputs ?? []).map((input) => input.stepId),
    ]);
    for (const fromId of parentIds) {
      if (!fromId || fromId === edge.id || !byId.has(fromId)) continue;
      const key = `${fromId}->${edge.id}`;
      if (seenEdge.has(key)) continue;
      seenEdge.add(key);
      edges.push({ from: fromId, to: edge.id, review: reviewFrom.has(fromId) });
      depsByStep.get(edge.id)!.push(fromId);
    }
  }

  // Only show the dependency DAG when the work has explicit step-to-step dependencies
  // or genuinely parallel steps; plain single-step works stay uncluttered.
  if (!edges.length && work.steps.length < 2) return null;

  const indegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const s of work.steps) {
    indegree.set(s.id, depsByStep.get(s.id)?.length ?? 0);
    outgoing.set(s.id, []);
  }
  for (const e of edges) {
    outgoing.get(e.from)!.push(e.to);
  }

  const layerIndex = new Map<string, number>();
  const queue: string[] = work.steps
    .filter((s) => (indegree.get(s.id) ?? 0) === 0)
    .map((s) => s.id);
  for (const id of queue) layerIndex.set(id, 0);

  const visited = new Set<string>();
  while (queue.length) {
    const cur = queue.shift()!;
    visited.add(cur);
    const curLayer = layerIndex.get(cur) ?? 0;
    for (const next of outgoing.get(cur) ?? []) {
      layerIndex.set(next, Math.max(layerIndex.get(next) ?? 0, curLayer + 1));
      const rem = (indegree.get(next) ?? 1) - 1;
      indegree.set(next, rem);
      if (rem === 0) queue.push(next);
    }
  }

  // Defensive fallback for any cycle or unvisited step: place sequentially after visited layers.
  let maxLayer = Math.max(0, ...layerIndex.values());
  for (const s of work.steps) {
    if (!visited.has(s.id)) {
      maxLayer += 1;
      layerIndex.set(s.id, maxLayer);
    }
  }

  const layerCount = Math.max(0, ...layerIndex.values()) + 1;
  const layers: Step[][] = Array.from({ length: layerCount }, () => []);
  for (const s of work.steps) {
    layers[layerIndex.get(s.id) ?? 0]!.push(s);
  }
  for (const col of layers) {
    col.sort((a, b) => (stepOrder.get(a.id) ?? 0) - (stepOrder.get(b.id) ?? 0));
  }

  return {
    layers,
    edges,
    depsByStep,
    hasParallelLayer: layers.some((col) => col.length > 1),
  };
}

function stepShortTitle(step: Step, index: number, zh: boolean): string {
  const clean = step.title?.trim();
  if (clean) return clean.length > 42 ? `${clean.slice(0, 40).trimEnd()}…` : clean;
  return zh ? `步骤 ${index + 1}` : `Step ${index + 1}`;
}

/**
 * Renders a responsive Work Step Dependency DAG card (`dag-ui`) with:
 * - Topological columns grouping parallel branches cleanly side-by-side (`T1 -> {T2a || T2b} -> T3 -> T4`)
 * - Crisp rounded orthogonal SVG connectors (`>= 3:1` contrast Light/Dark) computed from live DOM rects
 * - Clean vertical stacked layout with dependency chips on narrow 320/390px viewports (zero overflow)
 */
export function renderWorkDagMarkup(work: Work): string {
  const layout = computeWorkDagLayout(work);
  if (!layout) return "";
  const zh = language() === "zh-CN";
  const stepIndex = new Map(work.steps.map((s, idx) => [s.id, idx]));
  const stepById = new Map(work.steps.map((s) => [s.id, s]));

  const summaryBadge = layout.hasParallelLayer
    ? zh
      ? `含并行分支 · 共 ${work.steps.length} 步`
      : `Parallel branches · ${work.steps.length} steps`
    : zh
      ? `顺序依赖 · 共 ${work.steps.length} 步`
      : `Sequential flow · ${work.steps.length} steps`;

  const columnsHtml = layout.layers
    .map((layer, colIdx) => {
      const colLabel =
        layer.length > 1
          ? zh
            ? `阶段 ${colIdx + 1} · 并行 (${layer.length})`
            : `Stage ${colIdx + 1} · Parallel (${layer.length})`
          : zh
            ? `阶段 ${colIdx + 1}`
            : `Stage ${colIdx + 1}`;
      const nodesHtml = layer
        .map((step, layerPos) => {
          const idx = stepIndex.get(step.id) ?? 0;
          const branchTag = layerPos < 26 ? String.fromCharCode(65 + layerPos) : String(layerPos + 1);
          const indexLabel =
            layer.length > 1
              ? zh
                ? `并行分支 ${branchTag}`
                : `Branch ${branchTag}`
              : zh
                ? `第 ${idx + 1} 步`
                : `Step ${idx + 1}`;
          const deps = layout.depsByStep.get(step.id) ?? [];
          const depNames = deps.map((depId) => {
            const dIdx = stepIndex.get(depId) ?? 0;
            const dStep = stepById.get(depId);
            return dStep ? stepShortTitle(dStep, dIdx, zh) : depId;
          });
          const reviewBadge = step.reviewMode
            ? `<span class="dlv-dag-role">${h(
                zh
                  ? ({ self: "自检", independent: "独立复核", blind: "盲审" })[step.reviewMode]
                  : ({ self: "Self", independent: "Review", blind: "Blind" })[step.reviewMode],
              )}</span>`
            : "";
          const depsHtml = depNames.length
            ? `<div class="dlv-dag-deps" aria-label="${zh ? "前置步骤" : "Depends on"}"><small>${zh ? "承接：" : "After: "}${h(depNames.join("、"))}</small></div>`
            : "";
          return `<button type="button" class="dlv-dag-node" data-dag-step="${h(step.id)}" data-state="${h(step.status)}">
            <div class="dlv-dag-node-top">
              <span class="dlv-dag-index">${h(indexLabel)}</span>
              ${reviewBadge}
              <span class="work-tag" data-state="${h(step.status)}">${h(progressLabel(step.status))}</span>
            </div>
            <strong class="dlv-dag-title">${h(stepShortTitle(step, idx, zh))}</strong>
            <small class="dlv-dag-assignee">${h(assignee(step))}</small>
            ${depsHtml}
          </button>`;
        })
        .join("");
      return `<div class="dlv-dag-col${layer.length > 1 ? " is-parallel" : ""}" data-dag-layer="${colIdx}">
        <div class="dlv-dag-col-label">${h(colLabel)}</div>
        <div class="dlv-dag-col-nodes">${nodesHtml}</div>
      </div>`;
    })
    .join("");

  const edgesJson = h(JSON.stringify(layout.edges));
  return `<section class="dlv-dag-card" data-work-dag="${h(work.workId)}" data-dag-edges="${edgesJson}" aria-label="${zh ? "工作步骤依赖拓扑" : "Work step dependency map"}">
    <div class="dlv-dag-head">
      <strong>${zh ? "执行依赖图" : "Execution dependency map"}</strong>
      <span class="dlv-chip info">${h(summaryBadge)}</span>
    </div>
    <div class="dlv-dag-stage">
      <svg class="dlv-dag-svg" aria-hidden="true"></svg>
      <div class="dlv-dag-columns">${columnsHtml}</div>
    </div>
  </section>`;
}

/**
 * Draws smooth rounded orthogonal connectors (`r=10px`, >= 3:1 contrast) between rendered DAG nodes
 * on desktop/tablet (`>= 640px`), and wires click-to-focus onto the corresponding inline step.
 */
export function wireWorkDag(container: HTMLElement, onSelectStep?: (stepId: string) => void) {
  const card = container.querySelector<HTMLElement>("[data-work-dag]");
  if (!card) return;
  const stage = card.querySelector<HTMLElement>(".dlv-dag-stage");
  const svg = card.querySelector<SVGSVGElement>(".dlv-dag-svg");
  if (!stage || !svg) return;

  let edges: DagEdge[] = [];
  try {
    edges = JSON.parse(card.dataset.dagEdges || "[]") as DagEdge[];
  } catch {
    edges = [];
  }

  for (const node of card.querySelectorAll<HTMLButtonElement>("[data-dag-step]")) {
    node.onclick = () => onSelectStep?.(node.dataset.dagStep!);
  }

  const drawConnectors = () => {
    if (!stage.isConnected) return;
    // On narrow stacked layouts (<640px), hide horizontal SVG overlay and let dependency chips carry the link cleanly.
    if (window.innerWidth < 640 || !edges.length) {
      svg.replaceChildren();
      svg.setAttribute("width", "0");
      svg.setAttribute("height", "0");
      return;
    }
    const stageRect = stage.getBoundingClientRect();
    if (!stageRect.width || !stageRect.height) return;
    const w = Math.ceil(stage.scrollWidth);
    const hPx = Math.ceil(stage.scrollHeight);
    svg.setAttribute("width", String(w));
    svg.setAttribute("height", String(hPx));
    svg.setAttribute("viewBox", `0 0 ${w} ${hPx}`);

    const rects = new Map<string, { left: number; right: number; cy: number }>();
    for (const el of stage.querySelectorAll<HTMLElement>("[data-dag-step]")) {
      const r = el.getBoundingClientRect();
      rects.set(el.dataset.dagStep!, {
        left: r.left - stageRect.left + stage.scrollLeft,
        right: r.right - stageRect.left + stage.scrollLeft,
        cy: r.top - stageRect.top + stage.scrollTop + r.height / 2,
      });
    }

    const ns = "http://www.w3.org/2000/svg";
    const frag = document.createDocumentFragment();

    const defs = document.createElementNS(ns, "defs");
    for (const [id, cls] of [
      ["dagArrow", "dlv-dag-arrow"],
      ["dagArrowReview", "dlv-dag-arrow-review"],
    ] as const) {
      const marker = document.createElementNS(ns, "marker");
      marker.setAttribute("id", id);
      marker.setAttribute("viewBox", "0 0 10 10");
      marker.setAttribute("refX", "8.5");
      marker.setAttribute("refY", "5");
      marker.setAttribute("markerWidth", "7");
      marker.setAttribute("markerHeight", "7");
      marker.setAttribute("orient", "auto");
      const poly = document.createElementNS(ns, "path");
      poly.setAttribute("d", "M 1 1.5 L 8.5 5 L 1 8.5 z");
      poly.setAttribute("class", cls);
      marker.append(poly);
      defs.append(marker);
    }
    frag.append(defs);

    for (const e of edges) {
      const src = rects.get(e.from);
      const dst = rects.get(e.to);
      if (!src || !dst) continue;
      const x1 = src.right + 2;
      const y1 = src.cy;
      const x2 = dst.left - 3;
      const y2 = dst.cy;
      if (x2 <= x1 + 4) continue;

      const midX = x1 + (x2 - x1) / 2;
      const dy = y2 - y1;
      const r = Math.min(11, Math.abs(dy) / 2, (x2 - x1) / 3);
      let d: string;
      if (Math.abs(dy) < 2) {
        d = `M ${x1} ${y1} L ${x2} ${y2}`;
      } else {
        const sign = dy > 0 ? 1 : -1;
        d = [
          `M ${x1} ${y1}`,
          `L ${midX - r} ${y1}`,
          `Q ${midX} ${y1} ${midX} ${y1 + sign * r}`,
          `L ${midX} ${y2 - sign * r}`,
          `Q ${midX} ${y2} ${midX + r} ${y2}`,
          `L ${x2} ${y2}`,
        ].join(" ");
      }
      const path = document.createElementNS(ns, "path");
      path.setAttribute("d", d);
      path.setAttribute("class", e.review ? "dlv-dag-edge is-review" : "dlv-dag-edge");
      path.setAttribute("marker-end", e.review ? "url(#dagArrowReview)" : "url(#dagArrow)");
      frag.append(path);
    }
    svg.replaceChildren(frag);
  };

  requestAnimationFrame(drawConnectors);
  if (typeof ResizeObserver === "function") {
    const ro = new ResizeObserver(() => {
      if (!stage.isConnected) {
        ro.disconnect();
        return;
      }
      drawConnectors();
    });
    ro.observe(stage);
  }
}
