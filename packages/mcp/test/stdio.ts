import { fixtureRequest } from "../../../scripts/fixture-http.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, vi } from "vitest";
// The daemon is a sibling workspace package; the test drives it over real HTTP.
import { startServer } from "../../daemon/src/server.js";

type Started = Awaited<ReturnType<typeof startServer>>;
// Response bodies are asserted field by field; a loose type keeps the assertions readable.
export type Json = any;
// The same entry a CLI would configure. cwd is deliberately unrelated to the repo (see connect()).
export const launcherPath = fileURLToPath(new URL("../bin/keelbay-mcp.mjs", import.meta.url));

// Start one isolated workspace per suite. Tests in other files do not share
// memberships, learning policy, credentials or a catalog watcher.
export function stdioFixture() {
  let base: string;
  let home = "";
  let started: Started;
  const clients: Client[] = [];

  const post = async (path: string, body: unknown = {}) =>
    (await fixtureRequest(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then((r) => r.json())) as Json;
  const snapshot = async () => (await fixtureRequest(`${base}/api/snapshot`).then((r) => r.json())) as Json;

  async function connect(args: string[] = [], daemon = base) {
    const client = new Client({ name: "test-agent", version: "1.0.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [launcherPath, "--daemon", daemon, ...args],
        cwd: tmpdir(), // a real CLI spawns MCP servers from wherever it is running
        env: process.env as Record<string, string>,
        stderr: "ignore",
      }),
    );
    clients.push(client);
    return client;
  }
  const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
    try {
      const result = (await client.callTool({ name, arguments: args })) as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
      return { isError: Boolean(result.isError), text: result.content.map((c) => c.text).join("\n") };
    } catch (error) {
      // Schema violations are rejected by the protocol layer itself.
      return { isError: true, text: error instanceof Error ? error.message : String(error) };
    }
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "keelbay-mcp-"));
    vi.stubEnv("KEELBAY_HOME", home);
    started = await startServer(0, { seedDemo: true });
    base = `http://127.0.0.1:${started.port}`;
  });

  afterAll(async () => {
    await Promise.allSettled(clients.map((c) => c.close()));
    if (started) await new Promise<void>((resolve) => started.server.close(() => resolve()));
    if (home) rmSync(home, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  return { connect, call, post, snapshot, runtime: () => started.runtime, url: () => base };
}
