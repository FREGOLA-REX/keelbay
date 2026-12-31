#!/usr/bin/env node
import { mcpLauncher } from "./local.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { KeelbayClient } from "./client.js";
import { printConfig } from "./config.js";
import { createKeelbayServer } from "./server.js";

function arg(name: string) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main() {
  const daemon = arg("daemon") ?? process.env.KEELBAY_DAEMON ?? "http://127.0.0.1:8787";

  if (process.argv.includes("--print-config")) {
    // Not a protocol session, so stdout is free for humans here.
    console.log(printConfig({ nodePath: process.execPath, launcherPath: mcpLauncher, daemon }));
    return;
  }

  const sessionId = arg("session") ?? process.env.KEELBAY_SESSION;
  const client = new KeelbayClient(daemon, { sessionId, turnRunId: arg("turn"), home: arg("home") });
  // Older or offline daemons still expose the original tools and their actionable connection errors.
  const catalog = await client.catalog().catch(() => undefined);
  const server = createKeelbayServer(client, catalog, { textEntries: process.argv.includes("--text-entries") });
  process.stdin.once("end", () => void server.close());
  await server.connect(new StdioServerTransport());
  // stdout carries the protocol; diagnostics go to stderr only.
  console.error(`keelbay-mcp ready · daemon ${daemon}${sessionId ? ` · session ${sessionId}` : " · awaiting pairing"}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
