import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it, vi } from "vitest";
import { runIsolated } from "@keelbay/adapters";
// @ts-expect-error JavaScript evaluation driver
import { assignedSession, routes } from "../../../scripts/verification/work-session.mjs";

vi.mock("@keelbay/adapters", async importOriginal => ({
  ...await importOriginal<typeof import("@keelbay/adapters")>(), runIsolated: vi.fn(),
}));

it.each(["helium", "neon", "terra"])("matches the native %s Work connection without widening its scope", async key => {
  const route = routes[key], nativeText = route.provider === "antigravity";
  const name = "keelbay_work_submit";
  const assignment = "attempt-1", actor = "member";
  const sent: unknown[] = [], rejected: unknown[] = [];
  const turnEnded = vi.fn();
  let current = true;
  const rt = {
    bus: { deliveries: [{ recipientSessionId: actor, messageId: "input", submissionId: "turn", state: "submitted" }] },
    modules: {
      service: () => ({
        turnEnded,
        history: { assignment: () => ({ workId: "job", attempt: {} }) }, assignmentOmissions: () => [],
      }),
      sourceMessage: () => ({ dispatch: { ref: assignment } }),
      turnSource: () => { if (!current) throw Error("expired"); },
      catalog: () => ({
        modules: ["work"], allowed: [name], tools: [{
          name, description: "Submit", readonly: false,
          inputSchema: { type: "object", required: ["items"], properties: {
            items: { type: "array", items: { type: "object", required: ["name", "text"], properties: {
              name: { type: "string" }, text: { type: "string", maxLength: 32 },
            } } },
          } },
        }],
      }),
      call: async (reader: string, tool: string, args: unknown) => {
        sent.push({ reader, tool, args });
        return { accepted: true };
      },
    },
  };
  vi.mocked(runIsolated).mockImplementationOnce(async ({ tools, authorize }) => {
    const c = new Client({ name: "fixture", version: "1" });
    authorize("offline-probe");
    await c.connect(new StreamableHTTPClientTransport(new URL(tools!.url)));
    try {
      const submit = (item: unknown) => c.callTool({ name, arguments: { items: [item] } });
      const fields = (await c.listTools()).tools.find(t => t.name === name)!.inputSchema;
      expect(JSON.stringify(fields).includes("anyOf")).toBe(nativeText);
      expect((await submit("result=x = y")).isError === true).toBe(!nativeText);
      expect((await submit({ name: "result", text: "x = y" })).isError).toBeFalsy();
      expect((await submit("result=" + "z".repeat(33))).isError).toBe(true);
      expect((await submit("no separator")).isError).toBe(true);
      current = false;
      expect((await submit({ name: "result", text: "stale" })).isError).toBe(true);
    } finally { await c.close(); }
    return { ...route, session: "offline", text: "complete" };
  });
  await assignedSession(rt, actor, assignment, route, "Only this assignment", () => {}, 15, {
    tools: [name], onInvalidArguments: (result: unknown) => rejected.push(result),
  });
  expect(turnEnded).toHaveBeenCalledExactlyOnceWith(assignment, "turn", "no_result");
  expect(sent).toEqual(Array(nativeText ? 2 : 1).fill({ reader: actor, tool: name, args: { items: [{ name: "result", text: "x = y" }] } }));
  expect(rejected).toHaveLength(nativeText ? 2 : 3);
  expect(JSON.stringify(rejected)).not.toContain("separator");
});
