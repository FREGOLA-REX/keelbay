import { artifactReceipt, KeelbayClient } from "./client.js";
import { type Client } from "@modelcontextprotocol/sdk/client/index.js";
import { describe, expect, it } from "vitest";
import { type Json, stdioFixture } from "../test/stdio.js";

describe("MCP work and native turn binding", () => {
  const { connect, call, post, snapshot, runtime, url } = stdioFixture();

  it("carries an original requirement through the MCP schema, assignment and a corrected submission", async ({ onTestFinished }) => {
    const { id: roomId } = await post("/api/rooms", { title: "Original required" });
    for (const participantId of ["p_lead", "p_builder"]) await post("/api/rooms/" + roomId + "/members", { participantId });
    const grant = { roomId, sessionId: "s_lead" };
    await post("/api/access/work", { ...grant, expectedRevision: runtime().modules.roomRevision(roomId), delegate: true, auto: true, accept: true });
    onTestFinished(async () => {
      await post("/api/access/work", { ...grant, expectedRevision: runtime().modules.roomRevision(roomId), delegate: false, auto: false, accept: false });
    });
    const lead = await connect(["--session", "s_lead"]);
    const builder = await connect(["--session", "s_builder"]);
    const required = [{ name: "manifest", kind: "file" }];
    const created = await call(lead, "keelbay_plan_set", {
      roomId, objective: "Deliver the manifest", autoDispatch: true, idempotencyKey: "manifest-plan",
      steps: [{ id: "upload", title: "Hand over manifest", assignee: "@builder", effect: "local", produces: required }],
    });
    expect(created.isError, created.text).toBe(false);
    const { workId } = JSON.parse(created.text);
    const { submission } = JSON.parse((await call(builder, "keelbay_work_get", { workId })).text).steps[0];
    expect(submission.requiredItems).toEqual(required);
    expect(submission.instruction).toContain("4096 Unicode code points");
    const summary = { name: "manifest", text: "💡".repeat(4096) };
    const submit = (item: object) => call(builder, "keelbay_work_submit", { ...submission.arguments, items: [item] });
    expect((await submit({ ...summary, text: summary.text + "!" })).text).toContain("4096");
    expect((await submit(summary)).text).toContain("file_original_required: manifest");
    const bytes = Buffer.from("A17,109.00");
    const upload = await builder.callTool({ name: "keelbay_artifact_put", arguments: {
      conversationId: roomId, name: "manifest.csv", contentBase64: bytes.toString("base64"),
    } });
    const { artifactId } = artifactReceipt.parse(upload.structuredContent);
    const item = { ...summary, kind: "file", artifactId };
    const recorded = await submit(item);
    expect(recorded.isError, recorded.text).toBe(false);
    expect(JSON.parse(recorded.text)).toMatchObject({
      result: { state: "recorded" }, delivery: { state: "submitted" }, replayed: false,
    });
    expect(JSON.parse((await submit(item)).text)).toMatchObject({ result: { state: "recorded" }, replayed: true });
    const result = JSON.parse((await call(lead, "keelbay_work_get", { workId })).text);
    expect(result.actions[0].tool).toBe("keelbay_work_open");
    const page = await call(lead, "keelbay_work_open", { ...result.actions[0].arguments, format: "text" });
    expect(JSON.parse(page.text).text).toBe(bytes.toString());
    expect(result.askUser).toBeUndefined();
    const reviewed = JSON.parse((await call(lead, "keelbay_work_get", { workId })).text);
    expect(result.questionGuidance).toBeUndefined();
    expect(lead.getInstructions()).toContain("Only if a necessary user decision is missing");
    expect(reviewed.questionGuidance).toContain("not a pending decision");
    expect(Object.keys(reviewed.askUser).sort()).toEqual(["expectedRevision", "selection", "workId"]);
    const ask = { ...reviewed.askUser, question: "Which warehouse?", reason: "No location in the order" };
    expect((await call(lead, "keelbay_work_ask", ask)).isError).toBe(false);
    const answer = { workId, expectedRevision: 1, questionId: ask.selection, answer: "East" };
    expect((await call(lead, "keelbay_work_answer", answer)).isError).toBe(true);
    expect((await post("/api/tools/keelbay_work_answer", answer)).replayed).toBe(false);
    const resumed = JSON.parse((await call(lead, "keelbay_work_get", { workId })).text);
    expect(resumed.questionGuidance).toBeUndefined();
    expect(resumed.askUser).toBeUndefined();
    expect(resumed.clarification.answer.text).toBe("East");
    expect(resumed.actions[0].arguments.selection).not.toBe(reviewed.actions[0].arguments.selection);
  });

  it("runs an authorized DAG through three stdio agents and denies stale clients after revocation", async () => {
    const { id: roomId } = await post("/api/rooms", { title: "Contract test" });
    for (const participant of ["lead","builder","reviewer"])
      await post("/api/rooms/" + roomId + "/members", { participantId: "p_" + participant });
    const grant = { roomId, sessionId: "s_lead", delegate: true, auto: true, accept: true };
    await post("/api/access/work", { ...grant, expectedRevision: runtime().modules.roomRevision(roomId) });
    const [lead,builder,reviewer] = await Promise.all(["lead","builder","reviewer"].map(id => connect(["--session","s_" + id])));
    const invoke = async (client: Client, name: string, args: Record<string,unknown>) => {
      const response = await call(client,"keelbay_" + name,args);
      expect(response.isError, response.text).toBe(false);
      return JSON.parse(response.text);
    };
    const schemas = (await lead.listTools()).tools;
    for (const name of ["work_start","work_revise","work_dispatch","work_control","plan_set"]) {
      const tool = schemas.find(t=>t.name==="keelbay_"+name);
      expect(tool).toBeDefined();
      expect(JSON.stringify(tool!.inputSchema)).not.toMatch(/approveResult|reviewedInputDigest|takeover/);
    }
    for (const name of ["work_start", "work_revise", "plan_set"]) {
      const schema = schemas.find(t => t.name === "keelbay_" + name)!.inputSchema as Json;
      const spec = name === "plan_set" ? schema.properties.steps.items : name === "work_revise" ? schema.properties.step : schema;
      expect(spec.required).toContain("effect");
      expect(spec.properties.effect.enum).toEqual(["local", "external", "unknown"]);
    }
    const scoped = { roomId, objective: "Review", assignee: "@builder", requiredItems: ["result"], idempotencyKey: "scope" };
    const beforeScope = runtime().bus.deliveries.length;
    const missing = await call(lead, "keelbay_work_start", scoped);
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("effect");
    const alias = await call(lead, "keelbay_work_start", { ...scoped, effect: "local", assignee: "builder" });
    expect(alias.isError).toBe(true);
    expect(alias.text).toContain("@alias");
    const held = await invoke(lead, "work_start", { ...scoped, effect: "unknown" });
    expect(held.state).toBe("awaiting_release");
    expect(held.guidance).toContain("approval");
    expect(runtime().bus.deliveries).toHaveLength(beforeScope);
    const rooms = (await call(lead,"keelbay_room")).text.split(/\n\n(?=Room )/);
    expect(rooms.find(r => r.includes("[" + roomId + "]"))).toContain("delegate=yes, plan=yes, auto=yes, accept=yes");
    expect(rooms.find(r => r.includes("[room_dev]"))).toContain("cannot delegate or accept");
    expect((await call(builder,"keelbay_room")).text).not.toContain("delegate=yes");
    const request = { roomId, objective: "Refund", autoDispatch:true, idempotencyKey:"dag1", steps:[
      { id:"build", effect:"local", title:"Build", assignee:"@builder", produces:["contract"] },
      { id:"check", effect:"local", title:"Check", assignee:"@reviewer", produces:["review"], inputs:[{ stepId:"build",item:"contract" }] },
    ] };
    expect((await call(lead,"keelbay_plan_set",{ ...request, roomId:"room_dev", idempotencyKey:"different-room" })).isError).toBe(true);
    const {workId} = await invoke(lead,"plan_set",request);
    const a = (await invoke(builder,"work_get",{workId})).steps[0].attempt;
    expect((await call(builder,"keelbay_inbox")).text).toContain(a.id);
    await invoke(builder,"work_submit",{ workId, attemptId:a.id, idempotencyKey:"submit-build", items:[{ name:"contract",text:"Use cents" }] });
    const reviewInbox = await call(reviewer,"keelbay_inbox");
    const b = (await invoke(reviewer,"work_get",{workId})).steps[0].attempt;
    expect(reviewInbox.text).toContain(b.id);
    expect(b.inputs[0].text).toBe("Use cents");
    await invoke(reviewer,"work_submit",{workId,attemptId:b.id,consumed:[b.inputs[0].ref],idempotencyKey:"submit-check",items:[{name:"review",text:"verified"}]});
    expect((await call(lead,"keelbay_inbox")).text).toContain(workId);
    const ready = await invoke(lead, "work_get", { workId });
    expect(ready.state).toBe("awaiting_acceptance");
    const pin = ready.actions[0].arguments;
    expect(pin.selection).toMatch(/^[a-f0-9]{32}$/);
    const mismatch = {
      workId,
      attemptIds: [a.id, b.id.slice(1)],
      note: "review verified",
      idempotencyKey: "wrong",
      expectedRevision: 1,
    };
    expect((await call(lead, "keelbay_work_accept", mismatch)).isError).toBe(true);
    expect((await invoke(lead, "work_get", { workId })).accepted).toBeUndefined();
    const accept = { ...pin, note: "review verified" };
    await invoke(lead, "work_accept", accept);
    expect((await invoke(lead, "work_accept", accept)).replayed).toBe(true);
    const completed = await invoke(lead, "work_get", { workId });
    expect(completed.state).toBe("completed");
    expect(completed.accepted.attemptIds).toEqual([a.id,b.id]);
    const before = (await snapshot()).deliveries.length;
    const summary = { roomId, text: "Checked by @builder and @reviewer", notify: false, idempotencyKey: "report" };
    expect((await call(lead, "keelbay_send", summary)).text).toContain("nobody was woken");
    expect((await call(lead, "keelbay_send", summary)).isError).toBe(false);
    expect((await call(lead, "keelbay_send", {...summary, to:["builder"]})).isError).toBe(true);
    expect((await call(lead, "keelbay_send", {...summary, notify:true})).isError).toBe(true);
    expect((await snapshot()).deliveries.length).toBe(before);
    const recorded = runtime().bus.messages.filter(m => m.parts.some(p => "text" in p && p.text===summary.text));
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.conversationId).toBe(roomId);
    expect(recorded[0]?.mentions).toEqual([]);
    // supply-check: Internal m.dispatch prompt packets never leak into room search; genuine room posts remain searchable.
    expect((await invoke(lead, "search", { roomId, query: workId })).matches).toHaveLength(0);
    expect((await invoke(lead, "search", { roomId, query: "Checked by @builder" })).matches.length).toBeGreaterThan(0);
    await post("/api/access/work",{ ...grant, expectedRevision: runtime().modules.roomRevision(roomId), delegate:false, auto:false, accept:false });
    expect((await call(lead,"keelbay_room")).text).not.toContain("delegate=yes");
    expect((await call(lead,"keelbay_plan_set",{ ...request, idempotencyKey:"new" })).isError).toBe(true);
    expect((await fetch(url()+"/api/agent/s_lead/tools/keelbay_work_get",{method:"POST",body:JSON.stringify({workId})})).status).toBe(401);
  }, 15000);

  it("keeps native reading and an explicit input-set declaration bound to one attempt and connection", async () => {
    const { bus, bindings } = runtime();
    const session = bus.sessions.get("s_builder")!;
    const roomId = "room_dev";
    const content = "签发报告\r\n" + "材料🧾abc".repeat(2100) + "\r\n~~~csv\r\nID,status,days\r\n0007,late,12\r\n~~~";
    const file = await post("/api/artifacts", {
      conversationId: roomId, name: "receipt.md", contentBase64: Buffer.from(content).toString("base64"),
    });
    const message = (await post("/api/conversations/" + roomId + "/send", {
      text: "Read the exact version", artifactIds: [file.id], idempotencyKey: "native-file",
    })).message;
    const source = { messageId: message.id, revision: message.revision };
    const start = (idempotencyKey: string) => post("/api/tools/keelbay_work_start", {
      roomId, objective: "Confirm the receipt", assignee: session.id, effect: "local", idempotencyKey,
      requiredItems: ["report"], inputs: [source, { ...source, artifactId: file.id }],
    });
    const { workId, attemptId } = await start("first-turn-input");
    const second = await start("second-turn-input");
    const turn = "bound-inputs";
    let valid = true;
    bindings.startTurn(session, turn, attemptId, undefined, undefined, {
      inlineOnly: false, roomId, current: () => valid,
      tools: () => ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit"],
    });
    try {
      const launch = () => connect(["--session", session.id, "--turn", turn]);
      const [a, b, normal] = await Promise.all([launch(), launch(), connect(["--session", session.id])]);
      const read = async (client: Client, id = workId) => {
        const r = await call(client, "keelbay_work_get", { workId: id });
        expect(r.isError, r.text).toBe(false);
        return JSON.parse(r.text).steps[0];
      };
      const original = await read(normal);
      const step = await read(a);
      const refs = original.attempt.inputs.map((i: Json) => i.ref);
      expect(step.attempt.inputs.map((i: Json) => i.ref)).toEqual(refs);
      expect(original.submission.arguments).toEqual({ workId, attemptId, ref: refs[1] });
      expect((await read(a, second.workId)).submission.arguments.attemptId).toBe(second.attemptId);
      const target = step.submission.arguments;
      expect(target.ref).toBe(step.attempt.inputs[1].openAs);
      expect(target.ref).not.toBe(refs[1]);
      expect(target.attemptId).not.toBe(attemptId);
      expect((await read(a)).submission.arguments).toEqual(target);
      const other = await read(b);
      expect(other.submission.arguments.ref).not.toBe(target.ref);
      const open = (client: Client, args: object) => call(client, "keelbay_work_open", { ...args, format: "text" });
      expect((await open(b, target)).isError).toBe(true);
      expect((await open(a, { ...target, workId: second.workId })).isError).toBe(true);
      expect((await open(a, { ...target, attemptId: second.attemptId })).isError).toBe(true);
      expect((await open(a, { ...target, ref: target.ref.slice(0, -1) })).isError).toBe(true);
      const first = JSON.parse((await open(a, target)).text);
      expect(first.ref).toBe(refs[1]);
      expect(first.nextOffset).toBeGreaterThan(0);
      expect(first.submission).toBeUndefined();
      const columns = { ...target, table: { columns: ["status", "ID"] } };
      expect((await open(a, columns)).text).toContain("original_not_read");
      const only = { ...target, table: { columns: ["days"], where: [{ column: "ID", match: "prefix", values: ["00"] }] } };
      expect((await open(a, only)).text).toContain("Omit table");
      const summary = { ...target, table: { columns: ["ID"], summary: { groupBy: ["status"] } } };
      expect((await open(a, summary)).text).toContain("original_not_read");
      const byId = { ...target, table: { columns: ["days"], summary: { labels: ["ID", "status"] } } };
      expect((await open(a, byId)).text).toContain("original_not_read");
      const items = [{ name: "report", text: "Confirmed" }];
      const submit = (client: Client, fields: object) => call(client, "keelbay_work_submit", { ...fields, items });
      const full = { workId, attemptId, consumed: refs, idempotencyKey: "result-" + attemptId };
      expect((await submit(a, full)).text).toContain("original_not_read");
      let page = first, bytes = first.text;
      while (page.nextOffset !== null) {
        page = JSON.parse((await open(a, { ...target, offset: page.nextOffset })).text);
        bytes += page.text;
      }
      expect(bytes).toBe(content);
      expect(page.tables.blocks).toBe(1);
      expect(page.tables.instruction).toContain("table.where");
      const subset = JSON.parse((await open(a, only)).text);
      expect(subset.table).toMatchObject({ matchedRows: 1, totalRows: 1, rowNumbers: [1], rows: [["12"]] });
      const badGroup = { ...only, table: { ...only.table, summary: { groupBy: ["a", "b", "c", "d"] } } };
      expect((await open(a, badGroup)).text).toContain("table.where");
      expect((await open(b, only)).isError).toBe(true);
      const projection = JSON.parse((await open(a, columns)).text);
      expect(projection.table).toEqual({
        columns: ["status", "ID"], fromRow: 1, rows: [["late", "0007"]], totalRows: 1, nextRow: null, block: 1, format: "csv",
      });
      expect(projection.contentHash).toBe(first.contentHash);
      expect(projection.ref).toBe(refs[1]);
      const totals = JSON.parse((await open(a, summary)).text);
      expect(totals.table.summary.groups).toEqual([{
        key: ["late"], count: 1, values: [{ column: "ID", missing: 0, invalid: 1, firstInvalid: 1 }],
      }]);
      expect(totals.contentHash).toBe(first.contentHash);
      const labeled = JSON.parse((await open(a, byId)).text);
      expect(labeled.ref).toBe(first.ref);
      expect(labeled.contentHash).toBe(first.contentHash);
      expect(labeled.table.summary.groups[0].values[0].max).toEqual({
        row: 1, value: "12", ties: 1, labels: [{ column: "ID", value: "0007" }, { column: "status", value: "late" }],
      });
      expect((await open(b, byId)).isError).toBe(true);
      expect((await open(b, summary)).isError).toBe(true);
      expect(projection.submission).toBeUndefined();
      expect((await open(b, columns)).isError).toBe(true);
      const result = page.submission.arguments;
      expect(result.attemptId).toBe(target.attemptId);
      expect(result.idempotencyKey).toBe(full.idempotencyKey);
      expect(result.consumed).toHaveLength(1);
      const [binding] = result.consumed;
      expect(binding).toMatch(/^inputs:/);
      expect((await read(a)).submission.arguments).toEqual(result);
      expect((await read(normal)).submission.arguments).toEqual(full);
      for (const consumed of [[], undefined, [binding, binding], [binding, refs[0]], [binding.slice(0, -1)]])
        expect((await submit(a, { ...result, consumed })).text).toContain("missing_input");
      for (const rejected of [await submit(b, result), await submit(a, { ...result, attemptId: attemptId.slice(1) })]) {
        expect(rejected.isError).toBe(true);
        expect(rejected.text).toContain("turn_assignment_required");
        expect(rejected.text).toContain("keelbay_work_get");
      }
      expect((await submit(b, { ...result, attemptId })).text).toContain("submission.arguments.consumed");
      expect((await submit(a, { ...result, usedResources: [binding] })).text).toContain("exact version");
      expect((await submit(a, { ...result, usedResources: [refs[1]] })).text).toContain("resource_not_supplied");
      expect((await submit(normal, result)).isError).toBe(true);
      expect((await submit(normal, { ...result, attemptId })).text).toContain("missing_input");
      expect((await submit(a, { ...result, attemptId: second.attemptId })).isError).toBe(true);
      const inspect = async () => (await post("/api/tools/keelbay_work_get", { workId })).steps[0].attempt;
      expect((await inspect()).consumption).toBeUndefined();
      expect((await submit(a, result)).isError).toBe(false);
      expect(JSON.parse((await submit(normal, full)).text).replayed).toBe(true);
      const stored = await inspect();
      expect(stored.consumption.refs).toEqual(refs);
      expect(JSON.stringify(stored)).not.toContain(binding);
      const evidence = await post("/api/tools/keelbay_work_evidence", { workId });
      expect(evidence.attempts[0].inputCoverage.map((r: Json) => r.coverage)).toEqual(["complete", "complete"]);
      const workerReads = evidence.reads.filter((r: Json) => r.actor === session.id);
      expect([...new Set(workerReads.map((r: Json) => r.ref))].sort()).toEqual(refs.slice().sort());
      expect(evidence.reads.some((r: Json) => r.actor === "user" && r.ref === stored.items[0].ref)).toBe(true);
      valid = false;
      expect((await open(a, columns)).isError).toBe(true);
      expect((await open(a, target)).isError).toBe(true);
      expect((await submit(a, result)).isError).toBe(true);
    } finally {
      bindings.endTurn(turn);
    }
  }, 20000);


  it("leaves execution to the native host even when a coordinator has full file access", async () => {
    const { bus, bindings } = runtime();
    const { session } = bus.registerSession({
      session: {
        id: "s_hostsignalled", alias: "hostsignalled", provider: "codex", harness: "cli", host: "terminal",
        nativeIdentity: "catalog-fixture", displayName: "Managed", adapterId: "codex-native", communicationEnabled: true,
      },
    });
    const turn = "host-catalog";
    bindings.startTurn(session, turn);
    try {
      const native = await connect(["--session", session.id, "--turn", turn]);
      const { tools } = await native.listTools();
      const names = tools.map(t => t.name);
      expect(names).toContain("keelbay_artifact_get");
      expect(names).toContain("keelbay_send");
      expect(names).not.toContain("keelbay_status");
      expect(JSON.stringify(tools.find(t => t.name === "keelbay_search"))).toContain("attachmentText");
      const before = bus.runtime.get(session.id)?.execution;
      expect((await call(native, "keelbay_status", { state: "running" })).isError).toBe(true);
      const client = new KeelbayClient(url(), { sessionId: session.id, turnRunId: turn });
      await expect(client.status("running")).rejects.toThrow("host_controls_execution");
      expect(bus.runtime.get(session.id)?.execution).toBe(before);
      const inbox = await connect(["--session", "s_builder"]);
      expect((await inbox.listTools()).tools.map(t => t.name)).toContain("keelbay_status");
    } finally {
      bindings.endTurn(turn);
    }
  });

  it("transports explicit text entries only on an opted-in assignment and replays the same canonical review", async () => {
    const roomId = "room_dev";
    const { bus, bindings } = runtime();
    const author = bus.sessions.get("s_builder")!, reviewer = bus.sessions.get("s_reviewer")!;
    const submit = "keelbay_work_submit", get = "keelbay_work_get";
    const start = async (key: string) => {
      const { workId } = await post("/api/tools/keelbay_plan_set", {
        roomId, objective: "Review both figures", idempotencyKey: key, autoDispatch: true, steps: [
          { id: "source", title: "Draft", assignee: author.id, produces: ["one", "two"], effect: "local" },
          { id: "decision", title: "Review", assignee: reviewer.id, produces: ["note", "details"], effect: "local",
            requireInputReview: true, inputs: ["one", "two"].map(item => ({ stepId: "source", item })) },
        ],
      });
      return workId;
    };
    const workId = await start("entry-test");
    const view = () => post("/api/tools/" + get, { workId });
    const turn = "review-entry-turn";
    let current = true;
    const scope = { roomId, inlineOnly: false, current: () => current, tools: () => [get,submit] };
    const args = (actor: string) => ["--session", actor, "--turn", turn];
    const inspect = async (client: Client) => {
      const result = await call(client, get, { workId });
      expect(result.isError, result.text).toBe(false);
      return JSON.parse(result.text).steps[0];
    };
    const tool = async (client: Client) => (await client.listTools()).tools.find(t => t.name === submit)!;
    const first = (await view()).steps[0].current;
    bindings.startTurn(author, turn, first, undefined, undefined, {
      ...scope, omitInputs: { [submit]: ["changeRequests", "candidateReviews", "reviewGap"] },
    });
    try {
      const writer = await connect([...args(author.id), "--text-entries"]);
      const catalog = await tool(writer);
      expect(catalog.description).toContain("name=text");
      expect(JSON.stringify(catalog)).not.toMatch(/ref=reason|changeRequests|candidateReviews|reviewGap/);
      const { submission } = await inspect(writer);
      expect(submission.instruction).toContain("name=text");
      expect(submission.instruction).not.toContain("ref=reason");
      const output = { ...submission.arguments, items: ["one=cost = 12", { name: "two", text: "tax = 1" }] };
      expect((await call(writer, submit, { ...output, changeRequests: [] })).isError).toBe(true);
      const response = await call(writer, submit, output);
      expect(response.isError, response.text).toBe(false);
    } finally {
      bindings.endTurn(turn);
    }
    const assigned = (await view()).steps[1].current;
    const second = "review-second-turn";
    bindings.startTurn(reviewer, second, assigned, undefined, undefined, {
      ...scope, omitInputs: { [submit]: ["candidateReviews"] },
    });
    try {
      const base = ["--session", reviewer.id, "--turn", second];
      const [reader, standard, unbound] = await Promise.all([
        connect([...base,"--text-entries"]), connect(base), connect(["--session",reviewer.id,"--text-entries"]),
      ]);
      const details = await tool(reader);
      expect(details.description).toContain("ref=reason");
      expect(reader.getInstructions()).toContain("item format in the tool schema");
      expect(details.inputSchema.properties?.items).toMatchObject({ description: expect.stringContaining("One entry") });
      expect(details.inputSchema.properties?.changeRequests).toMatchObject({ items: { anyOf: [
        { type: "string" }, { type: "object", required: ["ref", "reason"] },
      ] } });
      expect(details.inputSchema.properties).not.toHaveProperty("candidateReviews");
      for (const client of [standard, unbound]) expect((await tool(client)).description).not.toContain("name=text");
      const { submission, attempt } = await inspect(reader);
      expect(submission.reviewInstruction).toContain("exact ref and reason");
      expect(submission.instruction).toContain("ref=reason");
      const refs = attempt.inputs.map((item: Json) => item.ref);
      expect(attempt.inputs.map((item: Json) => item.text)).toEqual(["cost = 12", "tax = 1"]);
      const rows = ["note=Two errors", "details=⚖️\nnet = 10\r\ntax=2\u0000end"];
      const corrections = [refs[0] + "=cost = 10", refs[1] + "=tax = 2"];
      const data = { ...submission.arguments, items: rows, changeRequests: corrections };
      const canonical = {
        ...data, attemptId: assigned, consumed: refs, items: [{ name: "note", text: "Two errors" }, { name: "details", text: rows[1]!.slice(8) }],
        changeRequests: [{ ref: refs[0], reason: "cost = 10" }, { ref: refs[1], reason: "tax = 2" }],
      };
      for (const client of [standard, unbound])
        expect((await call(client, submit, { ...data, consumed: refs })).isError).toBe(true);
      const reject = async (patch: object) => {
        const r = await call(reader, submit, { ...data, ...patch });
        expect(r.isError, r.text).toBe(true);
        return r.text;
      };
      for (const items of [[null], [], [false], ["no separator"], ["=blank"], ["note=", "details=ok"],
        ["note=only"], ["note=twice", "note=again"], ['{"name":"note","text":"wrong"}']]) await reject({ items });
      expect(await reject({items:["note="+"z".repeat(4097),rows[1]]})).toContain("4096");
      // A supplied quote always binds to that ref, including a mixed list
      // on a native text connection with an otherwise unscoped contract.
      expect(await reject({ changeRequests: [
        corrections[0], { ref: refs[1], reason: "tax = 2", quote: "cost = 12" },
      ] })).toContain("review_quote_not_found");
      for (const changeRequests of [[null], ["=no ref"], ["no separator"], [refs[0]+"="],
        ["output:other/one=not bound"], [corrections[0],corrections[0]], undefined]) await reject({ changeRequests });
      await reject({ attemptId: first });
      await reject({ reviewGap: "unavailable" });
      await reject({ usedResources: ["version:unsupplied"] });
      await reject({ consumed: [] });
      await reject({ candidateReviews: ["one=allow", "two=allow"] });
      expect((await view()).steps[1].attempt.items).toBeUndefined();
      const receipt = await call(reader, submit, data);
      expect(receipt.isError, receipt.text).toBe(false);
      expect(JSON.parse(receipt.text).result.changeRequestCount).toBe(2);
      const saved = await view();
      expect(saved.state).toBe("blocked");
      expect(saved.steps[1].attempt.items).toMatchObject(canonical.items);
      expect(saved.steps[1].attempt.changeRequests).toEqual(canonical.changeRequests);
      expect(saved.steps[1].attempt.consumption.refs).toEqual(refs);
      expect((await call(standard, submit, { ...canonical, attemptId: data.attemptId })).isError).toBe(true);
      expect(JSON.parse((await call(standard,submit,canonical)).text).replayed).toBe(true);
      await reject({changeRequests: []});
      current = false;
      await reject({});
      expect((await view()).attempts).toHaveLength(2);
    } finally {
      bindings.endTurn(second);
    }
  }, 20000);
});
