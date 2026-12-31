import { agents } from "./learning/agents.js";
import { team } from "./learning/team.js";
import { individual } from "./learning/individual.js";
import { learning, memory } from "./learning/index.js";
import { sandboxGuard } from "./learning/sandbox-guard.js";
import type { MemoryBus, SqliteSnapshotStore } from "@keelbay/core/node";
import { Host, type FetchHistory, type Plugin } from "./host.js";
import { context } from "./context.js";
import { work } from "./work.js";
import { plan } from "./plan.js";

const communication: Plugin = {
  name: "communication",
  install(host) {
    // A stopped daemon may have left queued (never submitted) deliveries.
    let startup = true;
    host.recover(async () => {
      if (!startup) return;
      // Queue release, admission and settlement already commit their own
      // changes. The writer may have handed off during host preflight.
      await host.bus.resumePending((m) => !m.dispatch);
      startup = false;
    });
  },
};
const builtins = [communication, context, work, plan, learning, sandboxGuard, memory, individual, team, agents];
export const INTELLIGENCE_MODULES = new Set(["learning", "sandbox-guard", "memory", "individual", "team", "semantic", "agents"]);

export function assemble(
  bus: MemoryBus,
  store: SqliteSnapshotStore,
  selection?: string[],
  extra: Plugin[] = [],
  fetchHistory?: FetchHistory,
  artifactBytes?: Host["artifactBytes"],
  intelligenceDisabled = false,
) {
  const host = new Host(bus, store, fetchHistory, artifactBytes);
  const configured =
    selection ??
    process.env.KEELBAY_MODULES?.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  const enabled = new Set(configured ?? builtins.map((m) => m.name));
  for (const name of enabled) if (!builtins.some((m) => m.name === name)) throw new Error("unknown module: " + name);
  if (intelligenceDisabled) {
    for (const name of INTELLIGENCE_MODULES) enabled.delete(name);
  }
  for (const plugin of builtins) {
    if (enabled.has(plugin.name) && plugin.requires?.every((dep) => host.has(dep)) !== false) host.mount(plugin);
  }
  for (const plugin of extra) {
    if (intelligenceDisabled && INTELLIGENCE_MODULES.has(plugin.name)) continue;
    host.mount(plugin);
  }
  return host;
}
