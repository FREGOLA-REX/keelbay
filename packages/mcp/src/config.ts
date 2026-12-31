const toml = (value: string) => JSON.stringify(value.replace(/\\/g, "/"));

/**
 * Connection snippets for the CLIs Keelbay targets. Printed, never written: editing a user's CLI
 * configuration is their decision. Paths are absolute because a CLI spawns the server from any cwd.
 */
export function printConfig(input: { nodePath: string; launcherPath: string; daemon: string }): string {
  const node = input.nodePath;
  const launcher = input.launcherPath;
  const env = input.daemon === "http://127.0.0.1:8787" ? "" : `\nenv = { KEELBAY_DAEMON = ${toml(input.daemon)} }`;
  return [
    "Keelbay MCP — connect a CLI to the Keelbay daemon",
    "",
    "0. Start the daemon. Ask a new client to call keelbay_pair, then confirm in Context.",
    "   Only for registered file inboxes, add --session SESSION_ID for that client.",
    "",
    "Codex  (~/.codex/config.toml)",
    "[mcp_servers.keelbay]",
    `command = ${toml(node)}`,
    `args = [${toml(launcher)}]${env}`,
    "",
    "Claude Code  (run once)",
    `claude mcp add keelbay -- "${node}" "${launcher}"`,
    "",
    "After pairing, call keelbay_handoffs to inspect shared material. Only registered inbox clients use keelbay_inbox.",
  ].join("\n");
}
