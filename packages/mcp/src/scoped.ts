import { KEELBAY_VERSION } from "@keelbay/core";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

// A one-invocation capability. No externally supplied address, static port,
// CORS or durable bearer. Authorization of each call stays with its owner.
export async function withScopedServer<T>(
  server: Server, signal: AbortSignal, run: (url: string) => Promise<T>,
  observe?: (method?: string) => void,
) {
  signal.throwIfAborted();
  const path = "/" + randomBytes(32).toString("hex");
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomBytes(24).toString("hex"), enableJsonResponse: true,
  });
  let authority = "";
  const http = createServer({ maxHeaderSize: 8192, requestTimeout: 10000 }, (req, res) => {
    if (!authority || req.headers.origin || req.url !== path || signal.aborted || req.headers.host !== authority) {
      res.writeHead(403).end();
      return;
    }
    observe?.(req.method);
    void transport.handleRequest(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    });
  });
  const stop = () => {
    authority = "";
    http.close();
    http.closeAllConnections();
  };
  try {
    await server.connect(transport);
    signal.throwIfAborted();
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    signal.throwIfAborted();
    signal.addEventListener("abort", stop, { once: true });
    const address = http.address();
    if (!address || typeof address === "string") throw Error("missing_local_port");
    authority = "127.0.0.1:" + address.port;
    return await run("http://" + authority + path);
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
    await server.close();
  }
}

const read = z.strictObject({ ref: z.string().min(1).max(256), offset: z.int().nonnegative().optional() });
export function originalServer<T extends z.ZodType>(
  open: (ref: string, offset: number, projection?: z.output<T>) => unknown, query?: T,
) {
  const schema = query ? read.extend({ table: query.optional() }) : read;
  const server = new Server({ name: "keelbay", version: KEELBAY_VERSION }, { capabilities: { tools: {} } });
  const name = "keelbay_read";
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{
      name, description: "Read one authorized source. Use the same ref with offset=nextOffset until null.",
      inputSchema: z.toJSONSchema(schema) as { type: "object" },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }],
  }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    try {
      if (request.params.name !== name) throw Error("denied");
      const input = schema.parse(request.params.arguments);
      const { ref, offset } = input;
      if ("table" in input && offset !== undefined) throw Error("ambiguous_request");
      const projection = "table" in input ? input.table as z.output<T> : undefined;
      return { content: [{ type: "text", text: JSON.stringify(open(ref, offset ?? 0, projection)) }] };
    } catch {
      // A denial must not distinguish a missing source from a revoked one.
      return { isError: true, content: [{ type: "text", text: "original_unavailable" }] };
    }
  });
  return server;
}

export type ScopedToolSpec = {
  name: string;
  description: string;
  schema: z.ZodType;
  handler: (input: unknown) => Promise<unknown> | unknown;
};

/** Strictly read-only, single-invocation MCP tool server for isolated study sessions (e.g. learning_probe / learning_prompt). */
export function scopedToolServer(tools: readonly ScopedToolSpec[]) {
  // W15-OBS-P3-01: Reject duplicate tool names fail-closed so ListTools and CallTool dispatch can never diverge.
  const byName = new Map<string, ScopedToolSpec>();
  for (const t of tools) {
    if (byName.has(t.name)) throw new Error(`duplicate_scoped_tool:${t.name}`);
    byName.set(t.name, t);
  }
  const server = new Server({ name: "keelbay", version: KEELBAY_VERSION }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: z.toJSONSchema(t.schema) as { type: "object" },
      annotations: { readOnlyHint: true, openWorldHint: false },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const spec = byName.get(request.params.name);
    if (!spec) return { isError: true, content: [{ type: "text", text: "tool_denied" }] };
    try {
      const parsed = spec.schema.parse(request.params.arguments);
      const result = await spec.handler(parsed);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (err) {
      const code = err instanceof Error && /^[a-z0-9_]{1,80}$/i.test(err.message) ? err.message : "tool_error";
      return { isError: true, content: [{ type: "text", text: code }] };
    }
  });
  return server;
}
