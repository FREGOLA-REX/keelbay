import { originalNumber } from "./json-document.js";
import { language } from "../locale.js";
import { escapeHtml } from "../format.js";

const OPEN_DEPTH = 2;
const PAGE = 200;

function leaf(value: unknown) {
  if (value === null) return `<span class="j-null">null</span>`;
  if (typeof value === "string") return `<span class="j-string">"${escapeHtml(value)}"</span>`;
  if (typeof value === "number") return `<span class="j-number">${value}</span>`;
  if (typeof value === "boolean") return `<span class="j-bool">${value}</span>`;
  return `<span>${escapeHtml(String(value))}</span>`;
}

function node(key: string | null, value: unknown, depth: number, query = ""): string {
  const filter = query && !key?.toLowerCase().includes(query) ? query : "";
  const label = key === null ? "" : `<span class="j-key">${escapeHtml(key)}</span><span class="j-colon">: </span>`;
  if (filter && (originalNumber(value) || !value || typeof value !== "object") &&
      !(originalNumber(value) ? JSON.stringify(value) : String(value)).toLowerCase().includes(filter)) return "";
  if (originalNumber(value))
    return `<div class="j-row">${label}<span class="j-number">${escapeHtml(JSON.stringify(value))}</span></div>`;
  if (value === null || typeof value !== "object") return `<div class="j-row">${label}${leaf(value)}</div>`;
  const entries = Array.isArray(value) ? value.map((v, i) => [String(i), v] as const) : Object.entries(value);
  const [open, close] = Array.isArray(value) ? ["[", "]"] : ["{", "}"];
  if (!entries.length) return filter ? "" : `<div class="j-row">${label}<span class="j-punct">${open}${close}</span></div>`;
  // Filter the complete parsed input before applying the display budget.
  // Array keys keep their original indexes, including hits beyond page one.
  const rows: string[] = [];
  let matched = 0;
  for (const [k, v] of entries) {
    if (!filter && rows.length === PAGE) { matched = entries.length; break; }
    const html = node(k, v, depth + 1, filter);
    if (!html) continue;
    matched++;
    if (rows.length < PAGE) rows.push(html);
  }
  if (!matched) return "";
  const shown = rows.join("");
  const zh = language() === "zh-CN";
  const omitted = matched - PAGE;
  const more = omitted > 0 ? `<div class="j-row j-more">… ${zh ? `另有 ${omitted} 项，请查看原文` : `${omitted} more · see Source`}</div>` : "";
  const count = zh ? `${entries.length} ${Array.isArray(value) ? "项" : "个字段"}`
    : Array.isArray(value) ? `${entries.length} items` : `${entries.length} keys`;
  return `<details class="j-node"${query || depth < OPEN_DEPTH ? " open" : ""}><summary>${label}<span class="j-punct">${open}</span><span class="j-count">${count}</span><span class="j-punct j-tail">${close}</span></summary><div class="j-children">${shown}${more}</div><div class="j-punct j-close">${close}</div></details>`;
}

export function renderJsonTree(el: HTMLElement, value: unknown) {
  const zh = language() === "zh-CN";
  const find = zh ? "查找键或值" : "Find key or value";
  el.innerHTML = `<div class="json-controls">
    <input type="search" aria-label="${find}" placeholder="${find}">
    <button class="text-button" type="button" data-open="true">${zh ? "全部展开" : "Expand all"}</button>
    <button class="text-button" type="button" data-open="false">${zh ? "全部折叠" : "Collapse all"}</button>
  </div><div class="json-tree"></div>`;
  const tree = el.querySelector<HTMLElement>(".json-tree")!;
  const input = el.querySelector("input")!;
  const render = () => {
    tree.innerHTML = node(null, value, 0, input.value.toLowerCase()) || (zh ? "没有匹配项" : "No matches");
  };
  input.oninput = render;
  for (const button of el.querySelectorAll<HTMLButtonElement>(".json-controls button"))
    button.onclick = () => {
      for (const group of tree.querySelectorAll("details")) group.open = button.dataset.open === "true";
    };
  render();
}
