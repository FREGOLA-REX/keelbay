import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it, vi } from "vitest";
import { runIsolated } from "@keelbay/adapters";
import { roomId, builder, lead, rt, call, configure, def, grant, propose, decide } from "../../__tests__/fixtures/learning.js";
// @ts-expect-error JavaScript evaluation driver
import { assignedSession, routes } from "../../../../scripts/verification/work-session.mjs";

vi.mock("@keelbay/adapters", async original => ({
  ...await original<typeof import("@keelbay/adapters")>(), runIsolated: vi.fn(),
}));

it.each([true, false])("uses the same native lookup scope with exact IDs and tickets (submission enabled: %s)", async submit => {
  await configure({ enabled: ["memory", "individual"] });
  const grantId = await grant(await def("Refund denomination"));
  const memory = await propose([grantId]);
  await decide(memory.id);
  const { workId } = await call("plan_set", {
    roomId, objective: "Check the refund", autoDispatch: true, idempotencyKey: "review",
    steps: [
      { id: "data", title: "Prepare", effect: "local", assignee: lead, produces: ["ledger"] },
      { id: "use", title: "Review", effect: "local", assignee: builder, produces: ["result"],
        inputs: [{ stepId: "data", item: "ledger" }] },
    ],
  });
  const { submission } = (await call("work_get", { workId }, lead)).steps[0];
  await call("work_submit", {
    ...submission.arguments, items: [{ name: "ledger", text: "Refund 12" }],
  }, lead);
  const attemptId = (await call("work_get", { workId })).steps[1].current;
  const memoryTool = "keelbay_memory_search", methods = "keelbay_individual_assets";
  const named = [memoryTool, methods, "keelbay_individual_review"];
  const sessionTools = rt.modules.catalog(builder).tools;
  const invalid: string[] = [];
  vi.mocked(runIsolated).mockImplementationOnce(async input => {
    input.authorize("offline");
    const client = new Client({ name: "lookup", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(input.tools!.url)));
    try {
      const invoke = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
      const value = (r: any) => {
        expect(r.isError, r.content[0].text).toBeFalsy();
        return JSON.parse(r.content[0].text);
      };
      const step = value(await invoke("keelbay_work_get", {})).steps[0];
      const ticket = step.submission.arguments.attemptId;
      expect(ticket).toMatch(/^task:/);
      const args = { workId, attemptId: ticket, query: "refund" };
      for (const tool of [methods, memoryTool]) {
        const incomplete = await invoke(tool, { query: "refund" });
        expect(incomplete.isError).toBe(true);
        expect(incomplete.content).toMatchObject([{ text: expect.stringMatching(/turn_assignment_required.*workId.*attemptId.*submission.arguments/) }]);
        expect(invalid).toContain(tool);
        const full = value(await invoke(tool, { ...args, attemptId }));
        const abbreviated = value(await invoke(tool, args));
        expect(abbreviated.entries).toEqual(full.entries);
        if (tool === memoryTool) expect(full.entries.map((r: any) => r.version)).toContain(memory.id);
        for (const change of [{ workId: "other" }, { attemptId: "task:other" }, { attemptId: undefined }, { workId: undefined }])
          expect((await invoke(tool, { ...args, ...change })).isError).toBe(true);
      }
      const { tools } = await client.listTools();
      expect(tools.some(t => t.name === "keelbay_work_submit")).toBe(submit);
      for (const name of named) {
        const schema = tools.find(t => t.name === name)!.inputSchema;
        expect(schema.required).toEqual(expect.arrayContaining(["workId", "attemptId"]));
        expect(sessionTools.find(t => t.name === name)!.inputSchema.required ?? []).not.toContain("attemptId");
      }
      await call("context_revoke", { grantId });
      const after = await invoke(memoryTool, args);
      const fullAfter = await invoke(memoryTool, { ...args, attemptId });
      expect(after.isError).toBe(fullAfter.isError);
      expect(after.content).toEqual(fullAfter.content);
      expect(JSON.stringify(after)).not.toContain(memory.id);
      expect(JSON.stringify(after)).not.toContain("decimal yuan");
    } finally { await client.close(); }
    return { ...routes.helium, session: "fixture", text: "no delivery" };
  });
  await assignedSession(rt, builder, attemptId, routes.helium, "Review", () => {}, 15, {
    tools: ["keelbay_work_get", ...named, ...(submit ? ["keelbay_work_submit"] : [])],
    onInvalidArguments: ({ name }: { name: string }) => invalid.push(name),
  });
});
