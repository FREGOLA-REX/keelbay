import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
export async function connectSession(clients, id, runtime, base) {
  const client = new Client({ name: "keelbay-fixture", version: "1.0.0" });
  clients.push(client);
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [
        fileURLToPath(new URL("../packages/mcp/bin/keelbay-mcp.mjs", import.meta.url)),
        "--session",
        id,
        "--home",
        runtime.paths.home,
        "--daemon",
        base,
      ],
    }),
  );
  const names = (await client.listTools()).tools.map((t) => t.name);
  return { client, names };
}
