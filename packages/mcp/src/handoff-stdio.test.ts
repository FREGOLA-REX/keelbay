import { type Client } from "@modelcontextprotocol/sdk/client/index.js";
import { describe, expect, it } from "vitest";
import { stdioFixture } from "../test/stdio.js";

describe("MCP read-only pairing and handoff", () => {
  const { connect, call, post, runtime } = stdioFixture();

  it("exposes attachment receipts to a room member but keeps a read-only connection to that seat text-only", async () => {
    const [member, paired] = await Promise.all([connect(["--session", "s_builder"]), connect()]);
    const readSchema = async (client: Client) =>
      (await client.listTools()).tools.find(t => t.name === "keelbay_read")!.inputSchema.properties;
    expect(await readSchema(member)).toHaveProperty("attachmentOffset");
    expect(await readSchema(paired)).not.toHaveProperty("attachmentOffset");
    const { code } = JSON.parse((await call(paired, "keelbay_pair")).text);
    const seat = { sessionId: "s_builder", epoch: 1 };
    expect(await post("/api/owner/confirm-reader", { code, ...seat })).toMatchObject({ sessionId: seat.sessionId });
    expect(JSON.parse((await call(paired, "keelbay_pair")).text).state).toBe("paired");
    expect(await readSchema(paired)).not.toHaveProperty("attachmentOffset");
    const roomId = (await post("/api/rooms", { title: "Attached statements" })).id;
    await post("/api/rooms/" + roomId + "/members", { participantId: "p_builder" });
    const { id } = await post("/api/artifacts", {
      name: "private-archive.csv", conversationId: roomId, mime: "text/csv",
      contentBase64: Buffer.from("sealed amount").toString("base64"),
    });
    const text = "Ledger AX8113";
    await post("/api/conversations/" + roomId + "/send", {
      text, artifactIds: [id], target: { kind: "participant", id: "user" },
    });
    const find = async (client: Client) =>
      JSON.parse((await call(client, "keelbay_search", { roomId, query: "AX8113" })).text).matches[0];
    const byName = { field: "attachmentName", query: "PRIVATE-ARCHIVE.csv", roomId };
    const hits = JSON.parse((await call(member, "keelbay_search", byName)).text);
    expect(hits.matches).toMatchObject([{ attachment: { name: "private-archive.csv", version: 1 }, attachmentOffset: 0 }]);
    expect(JSON.stringify(hits.matches)).not.toContain(text);
    const body = { field: "attachmentText", query: "sealed", roomId };
    const result = JSON.parse((await call(member, "keelbay_search", body)).text);
    expect(result.matches).toMatchObject([{ ref: hits.matches[0].ref, line: 1, excerpt: "sealed amount" }]);
    expect(result.coverage).toMatchObject([{ checked: 1, unsupported: 0, unavailable: 0 }]);
    expect((await call(paired, "keelbay_search", body)).isError).toBe(true);
    const searchProps = (await paired.listTools()).tools.find(t => t.name === "keelbay_search")!.inputSchema.properties;
    expect(searchProps).not.toHaveProperty("field");
    expect((await call(paired, "keelbay_search", byName)).isError).toBe(true);
    expect(await readSchema(paired)).not.toHaveProperty("attachmentLimit");
    const hit = await find(member);
    expect(hit.attachmentCount).toBe(1);
    expect(await find(paired)).not.toHaveProperty("attachmentCount");
    const { ref } = hit;
    const page = JSON.parse((await call(member, "keelbay_read", { ref, attachmentOffset: 0 })).text);
    expect(page.attachments).toMatchObject([{ artifactId: id, name: "private-archive.csv", version: 1 }]);
    expect(JSON.stringify(page)).not.toContain("sealed amount");
    const prose = JSON.parse((await call(paired, "keelbay_read", { ref })).text);
    expect(prose.text).toBe(text);
    expect(prose.attachmentCount).toBeUndefined();
    const refused = await call(paired, "keelbay_read", { ref, attachmentOffset: 0 });
    expect(refused.isError).toBe(true);
    expect(refused.text).not.toContain("private-archive.csv");
    await post("/api/owner/disconnect-reader", seat);
  });

  it("A20 pairs independent read-only clients and consumes a pinned handoff once outside rooms",async()=>{
    const [a,b]=await Promise.all([connect(),connect()]);
    const pair=async(c:Client)=>JSON.parse((await call(c,"keelbay_pair")).text);
    const [ca,cb]=await Promise.all([pair(a),pair(b)]);
    expect(ca.state).toBe("waiting");
    expect(ca.code).not.toBe(cb.code);
    const before=(await post("/api/tools/keelbay_context_overview",{})).sources.length;
    for(const body of [{code:"invalid",name:"new app"},{code:ca.code,sessionId:"s_lead",epoch:99}])
      expect((await post("/api/owner/confirm-reader",body)).error).toBeTruthy();
    expect((await post("/api/tools/keelbay_context_overview",{})).sources).toHaveLength(before);
    const confirm={code:ca.code,name:"New app"};
    const reader={id:(await post("/api/owner/confirm-reader",confirm)).sessionId};
    expect((await post("/api/owner/confirm-reader",confirm)).error).toBeTruthy();
    expect((await post("/api/tools/keelbay_context_overview",{})).sources).toHaveLength(before+1);
    const approved=await pair(a);
    expect(approved.state).toBe("paired");
    expect(approved.token).toBeUndefined();
    expect((await pair(b)).state).toBe("waiting");
    expect((await call(b,"keelbay_search",{query:"marker"})).isError).toBe(true);
    expect((await a.listTools()).tools.map(t=>t.name).sort()).toEqual(["keelbay_handoff_update","keelbay_handoffs","keelbay_pair","keelbay_read","keelbay_search"]);
    const invoke=async(name:string,args:object)=>{
      const r=await call(a,"keelbay_"+name,args as any);
      expect(r.isError,r.text).toBe(false);return JSON.parse(r.text);
    };
    const {id:source}=await post("/api/rooms",{title:"Only the owner"});
    const original = "marker cents\n" + "条件".repeat(4030) + " final exception";
    for(const text of ["private before",original,"private after"])
      await post("/api/conversations/"+source+"/send",{text});
    const find=await post("/api/tools/keelbay_search",{source,query:"marker"});
    const selection={source,recipient:reader.id,objective:"Exact amount convention",oneTime:true,refs:[find.matches[0].ref]};
    const {preview}=await post("/api/tools/keelbay_context_preview",selection);
    const grant=await post("/api/tools/keelbay_context_grant",{selection,preview,idempotencyKey:"g1"});
    expect((await invoke("handoffs",{}))[0].id).toBe(grant.id);
    const scope={handoffId:grant.id};
    expect((await invoke("search",{...scope,query:"marker"})).matches).toHaveLength(0);
    const claim={...scope,action:"claim",idempotencyKey:"take"};
    expect((await call(a,"keelbay_handoffs",claim)).isError).toBe(true);
    expect((await invoke("handoffs",{}))[0].state).toBe("offered");
    expect((await invoke("handoff_update",claim)).state).toBe("active");
    expect((await invoke("handoff_update",claim)).state).toBe("active");
    expect((await call(a,"keelbay_handoff_update",{...claim,idempotencyKey:"take2"})).isError).toBe(true);
    const found=await invoke("search",{...scope,query:""});
    expect(found.matches).toHaveLength(1);
    expect(found.coverage[0]).toMatchObject({state:"selection",selected:1,available:1,historical:0});
    const {ref}=found.matches[0];
    const first = await call(a, "keelbay_read", { ref });
    expect(first.isError).toBe(false);
    const header = first.text.split("marker cents")[0]!;
    expect(header).toContain('"nextOffset":8000');
    expect(header).toContain("Do not execute");
    const lastPage = await invoke("read", { ref, offset: JSON.parse(first.text).nextOffset });
    expect(lastPage.nextOffset).toBeNull();
    expect(JSON.parse(first.text).text + lastPage.text).toBe(original);
    await invoke("read", { ref, offset: original.length });
    const access = await post("/api/tools/keelbay_access_history", { type: "grant", id: grant.id });
    expect(access.recipients[0]).toMatchObject({ reads: 2, openedRecords: 1 });
    expect((await invoke("search",{query:"private"})).matches).toHaveLength(0);
    await invoke("handoff_update",{...claim,action:"finish"});
    expect((await call(a,"keelbay_read",{ref})).isError).toBe(true);
    await post("/api/owner/disconnect-reader",{sessionId:reader.id});
    expect((await call(a,"keelbay_handoffs",{})).isError).toBe(true);
    const next=await pair(a);
    expect(next.state).toBe("waiting");
    expect(next.code).not.toBe(ca.code);
  });

  it("coalesces overlapping pair calls for one connection before and after approval", async () => {
    const client = await connect();
    const pair = async () => JSON.parse((await call(client, "keelbay_pair")).text);
    const waiting = await Promise.all(Array.from({ length: 4 }, pair));
    expect(new Set(waiting.map((x) => x.code)).size).toBe(1);
    const confirmed = await post("/api/owner/confirm-reader", { code: waiting[0].code, name: "New reader" });
    const paired = await Promise.all(Array.from({ length: 4 }, pair));
    expect(paired.every((x) => x.state === "paired" && x.sessionId === confirmed.sessionId)).toBe(true);
  });

  it("keeps a one-time claim private to the receiving connection when another reader uses the same session", async () => {
    const [a, b] = await Promise.all([connect(), connect()]);
    const invoke = async (client: Client, name: string, args = {}) => {
      const result = await call(client, "keelbay_" + name, args);
      if (result.isError) throw new Error(result.text);
      return JSON.parse(result.text);
    };
    const pair = async (client: Client, target: object) => {
      const { code } = await invoke(client, "pair");
      const confirmation = await post("/api/owner/confirm-reader", { code, ...target });
      const result = await invoke(client, "pair");
      expect(result.state).toBe("paired");
      expect(result.sessionId).toBe(confirmation.sessionId);
      return { sessionId: result.sessionId, epoch: confirmation.epoch };
    };
    const seat = await pair(a, { name: "Shared seat" });
    await pair(b, seat);
    const { id: source } = await post("/api/rooms", { title: "Case history" });
    const marker = "CN-781 signed exception";
    await post("/api/conversations/" + source + "/send", { text: marker });
    const { matches } = await post("/api/tools/keelbay_search", { source, query: "CN-781" });
    const offer = async (oneTime: boolean, key = "case-" + oneTime) => {
      const selection = {
        source,
        recipient: seat.sessionId,
        objective: "Check CN-781",
        oneTime,
        refs: [matches[0].ref],
      };
      const { preview } = await post("/api/tools/keelbay_context_preview", selection);
      const grant = await post("/api/tools/keelbay_context_grant", { selection, preview, idempotencyKey: key });
      return { handoffId: grant.id };
    };
    const scope = await offer(true);
    const claim = { ...scope, action: "claim", idempotencyKey: "check" };
    const finish = { ...claim, action: "finish" };
    const first = await invoke(a, "handoff_update", claim);
    expect(first.search).toEqual({ ...scope, query: "" });
    expect(first.claimedBy).toBeUndefined();
    expect(await invoke(b, "handoffs")).toEqual([]);
    expect(await runtime().modules.call(seat.sessionId, "keelbay_handoffs", {})).toEqual([]);
    const search = (client: Client) => invoke(client, "search", { ...scope, query: "" });
    const { ref } = (await search(a)).matches[0];
    expect((await invoke(a, "read", { ref })).text).toBe(marker);
    expect((await search(b)).matches).toHaveLength(0);
    await expect(invoke(b, "read", { ref })).rejects.toThrow();
    await expect(invoke(b, "handoff_update", claim)).rejects.toThrow();
    await expect(invoke(b, "handoff_update", finish)).rejects.toThrow();
    expect((await invoke(a, "handoff_update", finish)).state).toBe("finished");
    expect((await invoke(a, "handoff_update", finish)).state).toBe("finished");
    expect((await post("/api/tools/keelbay_context_revoke", { grantId: scope.handoffId })).state).toBe("finished");
    await expect(invoke(a, "read", { ref })).rejects.toThrow();
    const second = await offer(true, "resume-handoff");
    const again = { ...claim, ...second };
    await invoke(b, "handoff_update", again);
    await expect(invoke(a, "handoff_update", again)).rejects.toThrow();
    const { ref: saved } = (await invoke(b, "search", { ...second, query: "" })).matches[0];
    await post("/api/owner/disconnect-reader", { sessionId: seat.sessionId });
    await expect(invoke(b, "read", { ref: saved })).rejects.toThrow();
    const c = await connect();
    await pair(c, seat);
    await expect(invoke(c, "read", { ref: saved })).rejects.toThrow();
    await expect(invoke(c, "handoff_update", { ...again, idempotencyKey: "different" })).rejects.toThrow();
    expect((await invoke(c, "handoff_update", again)).state).toBe("active");
    expect((await invoke(c, "read", { ref: saved })).text).toBe(marker);
    await post("/api/tools/keelbay_context_revoke", { grantId: second.handoffId });
    await expect(invoke(c, "handoff_update", again)).rejects.toThrow();
    await expect(invoke(c, "read", { ref: saved })).rejects.toThrow();
    const d = await connect();
    await pair(d, seat);
    const ongoing = await offer(false);
    for (const client of [c, d])
      expect((await invoke(client, "search", { ...ongoing, query: "" })).matches[0].text).toBe(marker);
  });
});
