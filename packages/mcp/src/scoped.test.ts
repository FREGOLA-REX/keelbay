import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it } from "vitest";
import { KeelbayClient } from "./client.js";
import { createKeelbayServer } from "./server.js";
import { originalServer, withScopedServer } from "./scoped.js";

it("restricts an ephemeral connection to the designated reader, closing it on abort", async () => {
  const control = new AbortController();
  const seen: unknown[] = [];
  const server = originalServer((ref, offset) => {
    if (ref !== "document") throw Error("private trace");
    seen.push({ ref, offset });
    return { nextOffset: null, text: "授权" };
  });
  await withScopedServer(server, control.signal, async url => {
    expect((await fetch(url, { headers: { origin: "http://localhost" } })).status).toBe(403);
    expect((await fetch(url + "0")).status).toBe(403);
    const client = new Client({ name: "test", version: "1.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    expect((await client.listTools()).tools.map(t => t.name)).toEqual(["keelbay_read"]);
    for (const [name, args] of [
      ["keelbay_work_submit", { ref: "document" }], ["keelbay_read", { ref: "different" }],
      ["keelbay_read", { ref: "document", offset: -1 }], ["keelbay_read", { ref: "document", path: "/" }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain("private trace");
    }
    const ok = await client.callTool({ name: "keelbay_read", arguments: { ref: "document" } });
    expect(JSON.stringify(ok)).toContain("授权");
    expect(seen).toEqual([{ ref: "document", offset: 0 }]);
    await client.close();
    control.abort();
    await expect(fetch(url)).rejects.toThrow();
  });
});

it("distinguishes invalid submission arguments from a daemon call without logging user text", async () => {
  const calls: string[] = [], observations: unknown[] = [];
  const backend = new KeelbayClient("http://127.0.0.1", { sessionId: "worker" });
  const name = "keelbay_work_submit";
  const catalog = { modules: ["work"], allowed: [name], tools: [{
    name, description: "Submit a result", readonly: false, inputSchema: {
      type: "object", required: ["items"], properties: {
        items: { type: "array", items: { type: "object", required: ["text"],
          properties: { text: { type: "string", maxLength: 12 } } } },
      },
    },
  }] };
  backend.catalog = async () => catalog;
  backend.invoke = async <T>(tool: string) => {
    calls.push(tool);
    return { saved: true } as T;
  };
  const server = createKeelbayServer(backend, catalog, { onInvalidArguments: receipt => { observations.push(receipt); } });
  await withScopedServer(server, AbortSignal.timeout(10000), async url => {
    const client = new Client({ name: "probe", version: "1.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    try {
      const submit = (text: string) => client.callTool({ name, arguments: { items: [{ text }] } });
      const bad = await submit("Sensitive note longer than allowed");
      expect(bad.isError).toBe(true);
      expect(calls).toEqual([]);
      expect(observations).toEqual([{ name, issues: [{ code: "too_big", path: "items.0.text", maximum: 12 }] }]);
      const good = await submit("Reviewed");
      expect(good.isError).not.toBe(true);
      expect(calls).toEqual([name]);
      expect(observations).toHaveLength(1);
    } finally {
      await client.close();
    }
  });
});
