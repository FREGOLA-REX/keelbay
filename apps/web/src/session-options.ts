import { api, type DiscoveredEndpoint } from "./api.js";
import { $, model, room } from "./state.js";
import { language, tr } from "./locale.js";
import { escapeHtml as html, initial, timeLabel } from "./format.js";
import { hostLabel, providerLabel, repeatedTitles } from "./model.js";
import "./session-options.css";

type Choice = {
  title: string;
  icon: string;
  provider: string;
  host: string;
  nativeId: string;
  sameName: boolean;
  alias?: string;
  facts?: string[];
  added: boolean;
  action: { kind: "register" | "add-session"; value: string };
};

function choice(item: Choice) {
  const alias = item.alias ? "@" + item.alias : "";
  const label = item.added ? tr("Added") : tr("Add");
  const details = [alias, item.provider, item.host, ...(item.facts ?? [])].filter(Boolean).join(" · ");
  const identity = item.sameName
    ? `<small class="choice-id">${tr("Native session ID")} <bdi dir="ltr">${html(item.nativeId)}</bdi></small>` : "";
  const accessible = [label, item.title, alias, item.provider, item.host, item.sameName && item.nativeId].filter(Boolean).join(" · ");
  return `<div class="member-option">
    <span class="avatar ${item.provider === "Claude" ? "claude" : ""}" aria-hidden="true">${html(item.icon)}</span>
    <div class="member-info"><b>${html(item.title)}</b><small title="${html(item.nativeId)}">${html(details)}</small>${identity}</div>
    <button type="button" data-${item.action.kind}="${html(item.action.value)}" aria-label="${html(accessible)}" ${item.added ? "disabled" : ""}>${label}</button>
  </div>`;
}

export function renderMemberOptions() {
  const sessions = model().sessions;
  const members = room().members;
  const allIn = sessions.length > 0 && sessions.every(item => members.includes(item.id));
  const options = sessions.map(item => choice({
    title: item.name, icon: initial(item), provider: item.provider, host: item.host,
    nativeId: item.nativeIdentity, sameName: item.sameName, alias: item.alias,
    added: members.includes(item.id), action: { kind: "add-session", value: item.id },
  }));
  const help = allIn ? tr("Every registered session is already here.") :
    sessions.length ? tr("Not in the list?") : tr("No sessions registered yet.");
  $("memberOptions").innerHTML = options.join("") + `<div class="member-more"><span>${help}</span>
    <button type="button" class="text-button" data-find-sessions>${tr("Find local sessions →")}</button></div>`;
}

export async function showDiscover() {
  const dialog = $("discoverDialog") as HTMLDialogElement;
  $("discoverOptions").innerHTML = `<p class="dialog-description">${tr("Looking for sessions on this computer…")}</p>`;
  if (!dialog.open) dialog.showModal();
  try {
    renderDiscover((await api.discover()).endpoints);
  } catch (error) {
    $("discoverOptions").innerHTML = `<p class="dialog-description">${html(error instanceof Error ? error.message : error)}</p>`;
  }
}

function endpointFacts(e: DiscoveredEndpoint) {
  return [
    e.adapterId ? (e.capabilities.write ? tr("supports native turns") : tr("read-only record")) : tr("receives through an inbox"),
    e.attached ? tr("also open elsewhere") : "",
    e.workdir ? e.workdir.split("/").slice(-2).join("/") : "",
    e.updatedAt ? `${language() === "zh-CN" ? "活跃于" : "active"} ${timeLabel(Date.parse(e.updatedAt))}` : "",
  ];
}

export function renderDiscover(endpoints: DiscoveredEndpoint[]) {
  const repeated = repeatedTitles(endpoints.map(e => e.displayName));
  const options = endpoints.map(e => choice({
    title: e.displayName, icon: providerLabel(e.provider)[0]!, provider: providerLabel(e.provider), host: hostLabel(e.host),
    nativeId: e.nativeSessionId, sameName: repeated(e.displayName), facts: endpointFacts(e),
    added: e.registered, action: { kind: "register", value: JSON.stringify(e) },
  }));
  $("discoverOptions").innerHTML = options.join("") || `<div class="dialog-empty">
    <span class="mascot" aria-hidden="true"><i class="agent-head"></i><i class="agent-body"></i></span>
    <b>${tr("No sessions found yet")}</b><p>${tr("Start one in a terminal and it shows up here.")}</p>
    <ol><li>${tr("Open a terminal and run")} <code>codex</code>, <code>claude</code> ${tr("or")} <code>agy</code></li>
    <li>${tr("Say anything, so it leaves a session record")}</li>
    <li>${tr("Come back and click ＋ next to “Sessions” on the left")}</li></ol></div>`;
}
