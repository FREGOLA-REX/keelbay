import "./palette.css";
import { isImeComposing } from "./dom-utils.js";
import { bindFileSearch } from "./file-search.js";
import { bi, language, tr } from "./locale.js";
import { $, stateLabels, ui, model, room, type ContextTab } from "./state.js";
import { escapeHtml, statusFor, initial, modeLabel, plural, sinceLabel } from "./format.js";
import { api } from "./api.js";
import { act } from "./data.js";
import { render } from "./render.js";
import { syncUrlFromState } from "./router.js";
import { selectRoom, selectSession, previewQuery, demoCollaboration, renameRoom } from "./actions.js";
import { showRules } from "./dialogs.js";
import { showDiscover } from "./session-options.js";

export type Command = { group: string; label: string; hint?: string; passage?: string; glyph: string; keywords?: string; source?: () => void; run: () => void };
const groupOrder = () => [tr("Rooms"), tr("Sessions"), tr("Actions"), tr("Views"), tr("Archived")];
let files: ReturnType<typeof bindFileSearch>;
let leaveContext: (() => void) | undefined;
let paletteHooks: {
  openContext?: (tab: ContextTab) => void;
  openCreateWork?: (roomId: string) => void;
  openResults?: (scope: { roomId: string } | { projectId?: string }) => void;
} = {};
let paletteIndex = 0;
let paletteItems: Command[] = [];

function commands(): Command[] {
  const current = room();
  const viewNames = { delivery: tr("Delivery"), room: tr("Room"), chat: tr("Chat"), flow: tr("Flow") } as const;
  const modules = ui.snapshot?.modules ?? [];
  const contextTabs: Array<{ tab: ContextTab; label: string; keywords: string; glyph: string; module?: string }> = [
    { tab: "history", label: tr("History"), keywords: "context history search", glyph: "⌕", module: "context" },
    { tab: "grants", label: tr("Handoffs"), keywords: "context handoffs grants", glyph: "⇄", module: "context" },
    { tab: "projects", label: tr("Projects"), keywords: "context projects trust policy", glyph: "▤", module: "context" },
    { tab: "pair", label: tr("Pair a reader"), keywords: "context pair reader mcp", glyph: "☍", module: "context" },
    { tab: "learning", label: tr("Learning"), keywords: "context learning memory rsi skills", glyph: "✦", module: "learning" },
    { tab: "agents", label: tr("Agents"), keywords: "context agents identity methods", glyph: "◎", module: "agents" },
  ];
  return [
    {group:tr("Views"),label:tr("Workspace overview"),keywords:"home work decisions",glyph:"⌂",run:()=>$("workspaceButton").click()},
    ...contextTabs
      .filter((item) => (!item.module || modules.includes(item.module)) && Boolean(paletteHooks.openContext))
      .map((item) => ({
        group: tr("Views"),
        label: `${tr("Context")} · ${item.label}`,
        keywords: item.keywords,
        glyph: item.glyph,
        run: () => paletteHooks.openContext?.(item.tab),
      })),
    ...(modules.includes("work") && paletteHooks.openResults
      ? [{
          group: tr("Views"),
          label: tr("Work results"),
          keywords: "results catalog accepted delivered shared",
          glyph: "✓",
          run: () => paletteHooks.openResults?.(current.id && ui.selection.kind === "room" ? { roomId: current.id } : {}),
        }]
      : []),
    ...model().rooms.map((r) => ({
      group: tr("Rooms"),
      label: r.name,
      hint: `${plural(r.members.length, "member")} · ${modeLabel(r.mode)}`,
      glyph: [...r.name][0] ?? "R",
      run: () => selectRoom(r.id),
    })),
    ...model().sessions.map((s) => ({
      group: tr("Sessions"),
      label: s.name,
      hint: `@${s.alias} · ${s.provider} · ${s.host} · ${stateLabels[statusFor(s)]}`,
      glyph: initial(s),
      keywords: `${s.alias} ${s.nativeIdentity}`,
      run: () => selectSession(s.id),
    })),
    { group: tr("Actions"), label: tr("New room"), glyph: "＋", keywords: "create room", run: () => $("createRoom").click() },
    { group: tr("Actions"), label: tr("Find local sessions"), hint: tr("Codex, Claude and Antigravity sessions on this computer"), glyph: "＋", keywords: "discover register", run: () => void showDiscover() },
    ...(current.id ? [
      ...(Object.keys(viewNames) as Array<keyof typeof viewNames>).map((view, i) => ({
        group: tr("Views"),
        label: `${language() === "zh-CN" ? "前往" : "Go to"} ${viewNames[view]}`,
        hint: String(i + 1),
        glyph: "◫",
        run: () => {
          leaveContext?.();
          if (ui.selection.kind !== "room") ui.selection = { kind: "room", id: ui.roomId };
          ui.view = view;
          render();
          syncUrlFromState("push");
        },
      })),
      {
        group: tr("Actions"),
        label: current.paused ? tr("Resume room delivery") : tr("Pause room delivery"),
        hint: current.name,
        glyph: current.paused ? "▷" : "Ⅱ",
        run: () => $("pauseRoom").click(),
      },
      { group: tr("Actions"), label: tr("Edit room rules"), hint: `v${current.revision}`, glyph: "✎", keywords: "rules limits budget policy collaboration", run: () => showRules("room") },
      { group: tr("Actions"), label: tr("Add members"), glyph: "＋", keywords: "member join", run: () => $("addMember").click() },
      ...(modules.includes("work") && paletteHooks.openCreateWork
        ? [{ group: tr("Actions"), label: bi("New work", "新建工作"), hint: current.name, glyph: "＋", keywords: "work assign create task", run: () => paletteHooks.openCreateWork?.(current.id) }]
        : []),
      { group: tr("Actions"), label: tr("Rename room"), hint: current.name, glyph: "✎", keywords: "rename room title name", run: () => renameRoom() },
    ] : []),
    ...(ui.selection.kind === "session" || current.id && ui.selection.kind === "room" ? [
      { group: tr("Actions"), label: tr("Preview what they receive"), glyph: "{}", keywords: "preview context", run: () => void previewQuery() },
    ] : []),
    { group: tr("Actions"), label: tr("Edit global rules"), hint: `v${model().globalRevision}`, glyph: "✎", keywords: "global rules", run: () => showRules("global") },
    { group: tr("Actions"), label: tr("Watch a demo"), hint: tr("every step is a real delivery"), glyph: "▷", run: () => void demoCollaboration() },
    ...model().archived.map((s) => ({
      group: tr("Archived"),
      label: `${tr("Restore")} ${s.name}`,
      hint: `${s.provider} · ${s.host} · ${language() === "zh-CN" ? `${sinceLabel(s.archivedAt)}归档` : `archived ${sinceLabel(s.archivedAt)}`}`,
      glyph: "↺",
      keywords: "archived unarchive",
      run: () => void act(() => api.updateSession(s.id, { archived: false }), language() === "zh-CN" ? `已恢复 ${s.name} 及其房间关系` : `${s.name} is back, with its rooms`),
    })),
  ];
}

function fuzzyScore(query: string, text: string) {
  if (!query) return 1;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const at = t.indexOf(q);
  if (at >= 0) return 100 - at;
  let i = 0;
  for (const c of t) if (c === q[i]) i += 1;
  return i === q.length ? 10 : 0;
}

function renderPalette() {
  const query = ($("paletteInput") as HTMLInputElement).value.trim();
  if (files?.active()) return files.search(true);
  paletteItems = commands()
    .map((c) => ({ c, score: fuzzyScore(query, `${c.label} ${c.hint ?? ""} ${c.keywords ?? ""} ${c.group}`) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.c)
    .slice(0, 12);
  // one heading per group: with a query, groups rank by their best match
  const rank = query ? [...new Set(paletteItems.map((c) => c.group))] : groupOrder();
  paletteItems.sort((a, b) => rank.indexOf(a.group) - rank.indexOf(b.group));
  paint();
}

function paint() {
  let group = "";
  $("paletteList").innerHTML = paletteItems.length
    ? paletteItems
        .map((c, i) => {
          const heading = c.group !== group ? `<div class="palette-group">${escapeHtml(c.group)}</div>` : "";
          group = c.group;
          return `${heading}<button type="button" id="palette-result-${i}" role="option" tabindex="-1" aria-selected="false" data-palette="${i}"><span class="palette-item-glyph">${escapeHtml(c.glyph)}</span><b>${escapeHtml(c.label)}</b>${c.hint ? `<small>${escapeHtml(c.hint)}</small>` : ""}${c.passage ? `<span class="palette-passage">${escapeHtml(c.passage)}</span>` : ""}</button>`;
        })
        .join("")
    : files.active() ? "" : `<p class="palette-empty">${language() === "zh-CN" ? "没有匹配的房间、会话或操作" : "No matching rooms, sessions or actions"}</p>`;
  selectItem(0);
}

// Pointer activation, keyboard navigation and the source button must agree
// even after the nested viewer closes. Keep the actual option nodes stable.
function selectItem(index: number) {
  const previous = $("paletteList").querySelector(".active");
  previous?.classList.remove("active");
  previous?.setAttribute("aria-selected", "false");
  paletteIndex = index;
  const source = paletteItems[index]?.source;
  const origin = $("fileOrigin") as HTMLButtonElement;
  origin.disabled = !source;
  origin.onclick = source ?? null;
  const active = document.getElementById("palette-result-" + index);
  if (active) {
    active.classList.add("active");
    active.setAttribute("aria-selected", "true");
    $("paletteInput").setAttribute("aria-activedescendant", active.id);
    active.scrollIntoView({ block: "nearest" });
  } else $("paletteInput").removeAttribute("aria-activedescendant");
}

export function openPalette() {
  if (!ui.model) return;
  const dialog = $("palette") as HTMLDialogElement;
  ($("paletteInput") as HTMLInputElement).value = "";
  files.reset();
  renderPalette();
  if (!dialog.open) dialog.showModal();
  $("paletteInput").focus();
}

function runPalette(index: number) {
  const command = paletteItems[index];
  if (!command) return;
  selectItem(index);
  if (!files.active()) ($("palette") as HTMLDialogElement).close();
  command.run();
}

export function bindPalette(
  inspect: (roomId: string, messageId: string) => void,
  onLeaveContext?: () => void,
  hooks?: {
    openContext?: (tab: ContextTab) => void;
    openCreateWork?: (roomId: string) => void;
    openResults?: (scope: { roomId: string } | { projectId?: string }) => void;
  },
) {
  leaveContext = onLeaveContext;
  paletteHooks = hooks ?? {};
  files = bindFileSearch(rows => {
    if (!rows) return renderPalette();
    paletteItems = rows;
    paint();
  }, inspect, onLeaveContext);
  $("paletteInput").addEventListener("input", () => {
    renderPalette();
  });
  $("paletteInput").addEventListener("keydown", (event) => {
    if (isImeComposing(event)) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const n = paletteItems.length || 1;
      selectItem((paletteIndex + (event.key === "ArrowDown" ? 1 : -1) + n) % n);
    } else if (event.key === "Enter") {
      event.preventDefault();
      runPalette(paletteIndex);
    }
  });
  $("paletteList").addEventListener("click", (event) => {
    const item = (event.target as HTMLElement).closest<HTMLElement>("[data-palette]");
    if (item) runPalette(Number(item.dataset.palette));
  });
  $("palette").addEventListener("click", (event) => {
    if (event.target === $("palette")) ($("palette") as HTMLDialogElement).close();
  });
}
