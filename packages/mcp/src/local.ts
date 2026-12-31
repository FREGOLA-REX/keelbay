import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Both workspace and compiled packages keep the launcher in bin/.
export const mcpLauncher = fileURLToPath(new URL("../bin/keelbay-mcp.mjs", import.meta.url));

/** Local explicit-session clients only. Never forward local credentials to a remote MCP daemon. */
export function credentialPath(home: string, daemon: string, session: string, turn?: string) {
  const url = new URL(daemon);
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    return;
  const file = createHash("sha256")
    .update(JSON.stringify(turn ? [url.port, session, turn] : [url.port, session]))
    .digest("hex");
  return join(home, "bindings", file);
}
