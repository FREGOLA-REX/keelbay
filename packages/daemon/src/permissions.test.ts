import { reviewedPost } from "../../../scripts/fixture-http.js";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import {fileURLToPath} from "node:url";
import {NativeTurnAdapter,codexCli,codexDialect} from "@keelbay/adapters";
import { credentialPath } from "@keelbay/mcp/local";
import { startServer } from "./server.js";
import { ownerKeyPath } from "./identity.js";

let started: Awaited<ReturnType<typeof startServer>>;
let root: string, home: string, base: string;
const auth = (id?: string, turn?: string) =>
  "Bearer " + readFileSync(id ? credentialPath(home, base, id, turn)! : ownerKeyPath(home), "utf8").trim();
const request = (path: string, credential?: string, body?: object, extra: Record<string, string> = {}) =>
  fetch(base + path, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", ...(credential ? { authorization: credential } : {}), ...extra },
    body: body ? JSON.stringify(body) : undefined,
  });
const owner = async (path: string, body?: object) => {
  const res = await request(path, auth(), await reviewedPost(base + path, body, { authorization: auth() }));
  const result = (await res.json()) as any;
  expect(res.ok, result.error).toBe(true);
  return result;
};
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "keelbay-authority-"));
  home = join(root, "daemon");
  vi.stubEnv("KEELBAY_HOME", home);
  vi.stubEnv("CODEX_HOME",root);
  vi.stubEnv("FAKE_CODEX_MODE","ok");
  const fake = fileURLToPath(new URL("../../adapters/src/native/fixtures/fake-codex.mjs", import.meta.url));
  started = await startServer(0, { seedDemo: true, native: (onTurnEnd) => [
    new NativeTurnAdapter({id:"codex-native",cli:{...codexCli,binary:async()=>fake},dialect:codexDialect(join(root,"sessions")),mcp:{command:process.execPath,args:[]},onTurnEnd})
  ] });
  base = "http://127.0.0.1:" + started.port;
});
afterEach(async () => {
  if(started.runtime.native[0]?.isRunning("s_turn")) started.runtime.interrupt("s_turn");
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  started.server.closeAllConnections();
  started.server.close();
  await once(started.server, "close");
  rmSync(root, { recursive: true, force: true });
});

it.each(["user", "s_builder"])("only publishes a committed upload by %s, even on a later preview", async actor => {
  const { bus, paths } = started.runtime;
  const db = new DatabaseSync(paths.db);
  const path = actor === "user" ? "/api/artifacts" : "/api/agent/s_builder/artifacts/put";
  const upload = () => request(path, auth(actor === "user" ? undefined : actor), {
    name: "核算.md", conversationId: "room_dev", contentBase64: Buffer.from("已核对").toString("base64"),
  });
  const observed: unknown[] = [];
  const off = bus.onEvent(event => {
    if (event.eventType === "ArtifactCreated")
      observed.push(db.prepare("SELECT id FROM artifacts WHERE id=?").get(event.entityId)?.id);
  });
  try {
    const seq = bus.events.at(-1)!.seq;
    db.exec("CREATE TRIGGER fail_upload BEFORE INSERT ON artifacts BEGIN SELECT RAISE(ABORT,'upload_fault'); END");
    const failed = await upload();
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: "artifact_registration_failed" });
    expect(observed).toEqual([]);
    expect((await owner("/api/snapshot")).artifacts).toEqual([]);
    expect(bus.events.at(-1)!.seq).toBe(seq);
    db.exec("DROP TRIGGER fail_upload");
    const persist = vi.spyOn(started.runtime, "persist");
    await owner("/api/conversations/room_dev/preview", { text: "继续" });
    expect(persist).not.toHaveBeenCalled();
    started.runtime.persist();
    expect(db.prepare("SELECT id FROM artifacts").all()).toEqual([]);
    const response = await upload();
    expect(response.ok).toBe(true);
    const file = await response.json() as { id?: string; artifactId?: string; version: number };
    const id = file.id ?? file.artifactId;
    expect(file.version).toBe(1);
    expect(observed).toEqual([id]);
    expect(bus.events.at(-1)).toMatchObject({ seq: seq + 1, entityId: id, eventType: "ArtifactCreated" });
    expect((await owner("/api/snapshot")).artifacts).toMatchObject([{ id, version: 1 }]);
    const original = await request("/api/artifacts/" + id + "/content", auth());
    expect(await original.text()).toBe("已核对");
  } finally {
    off();
    db.close();
  }
});

it("binds a draft upload to the exact local file without granting the room access", async () => {
  const { bus, paths } = started.runtime;
  const path = "/api/artifacts";
  const upload = {
    name: "hand-off.md", contentBase64: Buffer.from("exact bytes").toString("base64"),
    conversationId: "room_dev", uploadKey: randomUUID(), mime: "text/markdown",
  };
  const [first, repeated] = await Promise.all([owner(path, upload), owner(path, upload)]);
  expect(first).toEqual(repeated);
  expect(first.version).toBe(1);
  expect(JSON.stringify(first)).not.toContain(upload.uploadKey);
  expect(bus.events.filter(e => e.eventType === "ArtifactCreated")).toHaveLength(1);
  expect(bus.artifacts.size).toBe(1);
  const other = await owner("/api/sessions/s_builder/direct", {});
  const before = readdirSync(paths.artifacts);
  for (const changed of [
    { name: "other" }, { mime: "text/plain" }, { conversationId: other.id },
    { contentBase64: Buffer.from("wrong bytes").toString("base64") },
  ]) {
    const refused = await request(path, auth(), { ...upload, ...changed });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "upload_conflict" });
  }
  for (const changed of [{ uploadKey: "../path" }, { uploadKey: null }, { conversationId: "" }])
    expect((await request(path, auth(), { ...upload, ...changed })).status).toBe(422);
  expect(readdirSync(paths.artifacts)).toEqual(before);
  expect(bus.artifacts.size).toBe(1);
  const get = () => request("/api/agent/s_builder/artifacts/get", auth("s_builder"), { artifactId: first.id });
  expect((await get()).status).toBe(404);
  const { message } = await owner("/api/conversations/room_dev/send", {
    text: "verify", artifactIds: [first.id], target: { kind: "participant", id: "p_builder" },
  });
  expect(await (await get()).json()).toMatchObject({ contentBase64: upload.contentBase64 });
  expect(await owner(path, upload)).toEqual({ ...first, sourceMessageId: message.id });
  const fresh = await owner(path, { ...upload, uploadKey: randomUUID() });
  expect(fresh.id).not.toBe(first.id);
  expect(fresh.version).toBe(2);
  writeFileSync(first.storageKey, "different");
  const broken = await request(path, auth(), upload);
  expect(broken.status).toBe(409);
  expect(await broken.json()).toEqual({ error: "artifact_changed" });
  expect(readFileSync(first.storageKey, "utf8")).toBe("different");
  rmSync(first.storageKey);
  expect((await request(path, auth(), upload)).status).toBe(410);
  expect(existsSync(first.storageKey)).toBe(false);
  expect(bus.artifacts.size).toBe(2);
});

it("MCP catalog watch responds only to this actor's committed inventory and checks the credential again", async () => {
  const { modules, bus, store } = started.runtime;
  const actor = "s_lead", token = auth(actor);
  const root = "/api/agent/" + actor + "/tools";
  const query = root + "?watch=";
  const { revision: initial } = (await (await request(root, token)).json()) as { revision: string };
  expect(initial).toMatch(/^[a-f0-9]{64}$/);
  expect((await request(query + initial, auth("s_builder"))).status).toBe(401);
  expect((await request(query + initial, token, undefined, { "x-keelbay-turn": "different" })).status).toBe(401);
  expect((await request(query + "x", token)).status).toBe(422);
  const calls = vi.spyOn(modules, "catalogRevision");
  const first = request(query + initial, token);
  await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(1));
  const grant = { roomId: "room_dev", delegate: true, auto: false, accept: false };
  modules.authorize({ expectedRevision: modules.roomRevision(grant.roomId), ...grant, sessionId: "s_builder" });
  bus.moduleChanged("work", "unrelated");
  expect(() => store.command(bus, () => {
    bus.moduleChanged("grants", actor);
    throw Error("rollback");
  })).toThrow("rollback");
  expect(calls).toHaveBeenCalledTimes(1);
  modules.authorize({ expectedRevision: modules.roomRevision(grant.roomId), ...grant, sessionId: actor });
  const changed = modules.catalog(actor).revision;
  expect(changed).not.toBe(initial);
  expect(await (await first).json()).toEqual({ revision: changed });
  expect(await (await request(query + initial, token)).json()).toEqual({ revision: changed });
  calls.mockClear();
  const exit = request(query + changed, token);
  await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(1));
  await bus.leaveRoom({ conversationId: grant.roomId, participantId: "p_lead" });
  expect(await (await exit).json()).toEqual({ revision: initial });
  calls.mockClear();
  const pending = request(query + initial, token);
  await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(1));
  bus.rebindSession({ sessionId: actor, nativeIdentity: "new binding" });
  expect((await pending).status).toBe(401);
  expect((await request(root, token)).status).toBe(401);
});

it("MCP catalog watch releases the subscription when the waiting client disappears", async () => {
  const { modules } = started.runtime;
  const actor = "s_reviewer";
  const revision = modules.catalogRevision(actor);
  const subscribe = modules.onCatalogChange.bind(modules);
  const stopped = vi.fn();
  vi.spyOn(modules, "onCatalogChange").mockImplementation((who, check) => {
    const stop = subscribe(who, check);
    return () => { stop(); stopped(); };
  });
  const controller = new AbortController();
  const watch = fetch(base + "/api/agent/" + actor + "/tools?watch=" + revision, {
    headers: { authorization: auth(actor) }, signal: controller.signal,
  });
  await vi.waitFor(() => expect(modules.onCatalogChange).toHaveBeenCalledOnce());
  controller.abort();
  await expect(watch).rejects.toMatchObject({name:"AbortError"});
  await vi.waitFor(() => expect(stopped).toHaveBeenCalledOnce());
});

it("one-time browser pairing never confers owner access to an agent and expires", async () => {
  for (const path of ["/api/snapshot", "/api/events/stream", "/api/discover", "/api/rooms/room_dev/access"])
    expect((await request(path)).status).toBe(401);
  const lead = auth("s_lead");
  expect((await request("/api/owner/issue", lead, {})).status).toBe(403);
  expect((await request("/api/tools/keelbay_work_list", lead, { roomId: "room_dev" })).status).toBe(403);
  const issue = await owner("/api/owner/issue", {});
  const connect = () =>
    request("/api/owner/connect", undefined, { code: issue.code }, { origin: base, "sec-fetch-site": "same-origin" });
  const first = await connect();
  expect(first.status).toBe(200);
  expect((await connect()).status).toBe(401);
  const cookie = first.headers.get("set-cookie")!;
  expect(cookie).toContain("HttpOnly");
  expect(cookie).toContain("SameSite=Strict");
  const headers = { cookie: cookie.split(";")[0], origin: base, "sec-fetch-site": "same-origin" };
  expect((await request("/api/snapshot", undefined, undefined, headers)).status).toBe(200);
  expect((await request("/api/owner/issue", undefined, {}, headers)).status).toBe(403);
  expect((await request("/api/agent/s_lead/room", undefined, undefined, headers)).status).toBe(401);
  const clock = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(clock + 9 * 3600_000);
  expect((await request("/api/snapshot", undefined, undefined, headers)).status).toBe(401);
});

it("checks legacy methods, tools and live turn scope against the current credential", async () => {
  const previous = auth("s_builder");
  const agent = "/api/agent/s_builder";
  expect((await request(agent + "/room", previous)).status).toBe(200);
  for (const p of ["/status", "/send", "/inbox", "/artifacts/get", "/artifacts/put", "/tools/keelbay_work_get"]) {
    for (const token of [undefined, auth(), auth("s_lead")])
      expect((await request(agent + p, token, {})).status).toBe(401);
  }
  const { bus, bindings } = started.runtime;
  const s = bus.sessions.get("s_builder")!;
  bindings.startTurn(s, "temporary");
  const turn = auth("s_builder", "temporary");
  expect((await request(agent + "/room", turn)).status).toBe(401);
  const head = { "x-keelbay-turn": "temporary" };
  expect((await request(agent + "/room", turn, undefined, head)).status).toBe(200);
  bindings.endTurn("temporary");
  expect(existsSync(credentialPath(home, base, s.id, "temporary")!)).toBe(false);
  expect((await request(agent + "/room", turn, undefined, head)).status).toBe(401);
  await owner("/api/sessions/s_builder/communication", { enabled: false });
  expect((await request(agent + "/room", previous)).status).toBe(401);
  await owner("/api/sessions/s_builder/communication", { enabled: true });
  const next = auth(s.id);
  expect(next === previous).toBe(false);
  await owner("/api/sessions/s_builder/rebind", { nativeIdentity: "fresh-identity" });
  expect((await request(agent + "/room", next)).status).toBe(401);
  started.runtime.modules.remove("communication");
  expect((await request(agent + "/inbox", auth(s.id), {})).status).toBe(409);
  expect((await request("/api/conversations/room_dev/send", auth(), { text: "blocked" })).status).toBe(409);
});

it("A02: rejoining cannot restore older attachments, reply references, inbox or search", async () => {
  const { id } = await owner("/api/artifacts", {
    name: "contract.txt",
    contentBase64: Buffer.from("INTERNAL_ONLY").toString("base64"),
  });
  const { message } = await owner("/api/conversations/room_dev/send", {
    text: "private_marker",
    target: { kind: "participant", id: "p_builder" },
    artifactIds: [id],
  });
  const agent = "/api/agent/s_builder";
  const token = auth("s_builder");
  const file = () => request(agent + "/artifacts/get", token, { artifactId: id });
  expect((await file()).status).toBe(200);
  const other = await owner("/api/rooms", { title: "Other" });
  await owner("/api/rooms/" + other.id + "/members", { participantId: "p_builder" });
  expect(
    (await request(agent + "/send", token, { text: "not allowed", artifactIds: [id], roomId: other.id })).status,
  ).toBe(404);
  await owner("/api/rooms/room_dev/members/p_builder/leave", {});
  await owner("/api/rooms/room_dev/members", { participantId: "p_builder" });
  expect((await file()).status).toBe(404);
  expect((await request(agent + "/send", token, { replyToMessageId: message.id, text: "forbidden" })).status).toBe(404);
  expect(await (await request(agent + "/inbox", token, {})).json()).toMatchObject({ items: [] });
  expect(
    await (await request(agent + "/tools/keelbay_search", token, { query: "private_marker" })).json(),
  ).toMatchObject({ matches: [] });
  expect(started.runtime.bus.receipts.filter((r) => r.proofLevel === "agent_ack")).toHaveLength(0);
});

it("agent file operations stay inside the workdir and preserve existing local bytes", async () => {
  const dir = join(root, "work");
  mkdirSync(dir);
  const s = await owner("/api/sessions", { provider: "codex", nativeIdentity: "file-scope", workdir: dir });
  const path = "/api/agent/" + s.id + "/artifacts/";
  const token = auth(s.id);
  symlinkSync(home, join(dir, "foreign"), "dir");
  expect((await request(path + "put", token, { path: "foreign/control/owner.key" })).status).toBe(403);
  writeFileSync(join(dir, "a"), "original");
  const put = await request(path + "put", token, { path: "a" });
  const { artifactId } = (await put.json()) as any;
  expect(artifactId).toBeTruthy();
  writeFileSync(join(dir, "a"), "user edit");
  expect((await request(path + "get", token, { artifactId, writeTo: "a" })).status).toBe(409);
  expect((await request(path + "get", token, { artifactId, writeTo: "foreign/copy" })).status).toBe(403);
  expect((await request(path + "get", token, { artifactId, writeTo: "b" })).status).toBe(200);
  expect(readFileSync(join(dir, "b"), "utf8")).toBe("original");
  expect(readFileSync(join(dir, "a"), "utf8")).toBe("user edit");
  expect(existsSync(join(home, "copy"))).toBe(false);
  writeFileSync(started.runtime.bus.artifacts.get(artifactId)!.storageKey, "changed");
  expect((await request(path + "get", token, { artifactId })).status).toBe(409);
});

it("a native result permission belongs only to the bound turn, assignment and recipient", async () => {
  const { bus, bindings } = started.runtime;
  const s = bus.sessions.get("s_builder")!;
  const first = {
    roomId: "room_dev",
    objective: "Check amount",
    assignee: s.id,
    requiredItems: ["result"],
    effect: "local",
    idempotencyKey: "1",
  };
  const a = await owner("/api/tools/keelbay_work_start", first);
  const b = await owner("/api/tools/keelbay_work_start", { ...first, idempotencyKey: "2" });
  const endpoint = "/api/agent/" + s.id + "/tools/keelbay_work_submit";
  const body = (x: typeof a) => ({
    workId: x.workId,
    attemptId: x.attemptId,
    items: [{ name: "result", text: "123.45" }],
    idempotencyKey: x.workId,
  });
  bindings.startTurn(s, "isolated", a.attemptId);
  const token = auth(s.id, "isolated"),
    head = { "x-keelbay-turn": "isolated" };
  const submit = (x: typeof a) => request(endpoint, token, body(x), head);
  expect((await submit(b)).status).toBe(403);
  expect((await submit(a)).status).toBe(200);
  expect(((await (await submit(a)).json()) as any).replayed).toBe(true);
  bindings.endTurn("isolated");
  expect((await submit(a)).status).toBe(401);
  expect((await owner("/api/tools/keelbay_work_get", { workId: b.workId })).steps[0].attempt.items).toBeUndefined();
});

it("workspace work summaries are owner-only, current and never attest to opening a result", async () => {
  const { workId, attemptId } = await owner("/api/tools/keelbay_work_start", {
    roomId: "room_dev",
    assignee: "s_builder",
    objective: "Check the refund contract",
    effect: "local",
    requiredItems: ["result"],
    idempotencyKey: "summary",
  });
  const call = (actor: string, op: string, body: object) =>
    request("/api/agent/" + actor + "/tools/keelbay_" + op, auth(actor), body);
  expect(
    (
      await call("s_builder", "work_submit", {
        workId,
        attemptId,
        items: [{ name: "result", text: "only visible in work detail" }],
        idempotencyKey: "return",
      })
    ).ok,
  ).toBe(true);
  const entries = await owner("/api/tools/keelbay_work_list", {});
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({
    workId,
    roomId: "room_dev",
    state: "awaiting_acceptance",
    steps: [{ status: "delivered" }],
  });
  expect(JSON.stringify(entries)).not.toContain("only visible");
  const overview = await owner("/api/tools/keelbay_work_overview", {});
  expect(overview.decisions.entries).toEqual(entries);
  expect((await call("s_builder", "work_overview", { roomId: "room_dev" })).status).toBe(403);
  expect((await call("s_lead", "work_overview", {})).status).toBe(403);
  expect((await owner("/api/tools/keelbay_work_evidence", { workId })).reads).toEqual([]);
  expect((await call("s_builder", "work_list", {})).status).toBe(403);
  expect((await call("s_lead", "work_list", {})).status).toBe(403);
  const scoped = await call("s_builder", "work_list", { roomId: "room_dev" });
  expect(await scoped.json()).toMatchObject([{ workId }]);
  expect(await (await call("s_lead", "work_list", { roomId: "room_dev" })).json()).toEqual([]);
});

it("does not allow users or unbound chat clients to forge a native approval notice", async () => {
  const flags = { approvalBlocked: "plan", turnRunId: "other-session" };
  const sent = await owner("/api/conversations/room_dev/send", { text: "Request", ...flags });
  expect(sent.message.approvalBlocked).toBeUndefined();
  const response = await request("/api/agent/s_lead/send", auth("s_lead"), {
    text: "The plan was blocked", roomId: "room_dev", notify: false, ...flags,
  });
  expect(response.ok).toBe(true);
  const reply = await response.json() as any;
  expect(reply.message.approvalBlocked).toBeUndefined();
  expect(reply.message.turnRunId).toBeUndefined();
  expect(reply.deliveries).toEqual([]);
});

// Isolated daemon, real owner and turn credentials. The test controls when
// host output arrives so access can change while a call is being settled.
async function attachCodex(rooms: string[]) {
  const {bus,modules,bindings}=started.runtime;
  const {session} = bus.registerSession({
    session: { id:"s_turn", alias:"turn",displayName:"Scoped Codex",workdir:root,adapterId:"codex-native", nativeIdentity:"thread",provider:"codex",harness:"cli",host:"terminal",communicationEnabled:true },
    participantId:"p_turn",
  });
  const sessionId=session.id;
  for(const roomId of rooms) await bus.joinRoom({conversationId:roomId,participantId:"p_turn"});
  const access = async (roomId:string) => (await owner("/api/rooms/"+roomId+"/access")).codex.find((s:any)=>s.sessionId===sessionId);
  const grant=async (roomId:string, enabled:boolean, delegate=true) =>
    owner("/api/access/work",{expectedRevision:started.runtime.modules.roomRevision(roomId),roomId,sessionId,delegate,auto:delegate,accept:delegate,codex:{enabled,revision:(await access(roomId)).revision}});
  const service=modules.service<import("./modules/work.js").WorkService>("work")!;
  function start(turn:string,message:import("@keelbay/core").Message,assignment?:string) {
    const consent=service.nativeConsent(session,message,assignment);
    bindings.startTurn(session,turn,assignment,consent);
    const token=auth(sessionId,turn);
    return {consent, call:(name:string, input:object)=>request("/api/agent/"+sessionId+"/tools/keelbay_"+name,token,input,{"x-keelbay-turn":turn})};
  }
  return {session,access,grant,sessionId,service,start};
}

it("scopes host confirmation hints to this room's delegate, and never treats a hint as authority", async () => {
  const roomId = "room_dev", other = (await owner("/api/rooms", { title: "Separate" })).id;
  await owner("/api/rooms/" + other + "/members", { participantId: "p_lead" });
  const { grant, service, session } = await attachCodex([roomId, other]);
  const delegate = (roomId: string, enabled: boolean) =>
    owner("/api/access/work", { expectedRevision: started.runtime.modules.roomRevision(roomId), roomId, sessionId:"s_lead", delegate: enabled, auto: enabled, accept: false });
  const member = async (room: string, actor = "s_lead") => {
    const resp=await request("/api/agent/" + actor + "/room", auth(actor));
    expect(resp.ok).toBe(true);
    const data=await resp.json() as {rooms:{roomId:string;members:{alias:string}[]}[]};
    return data.rooms.find(r=>r.roomId===room)?.members.find(m=>m.alias==="turn");
  };
  await delegate(roomId,true);
  expect(await member(roomId)).toMatchObject({ resultMayPrompt: true });
  expect(await member(roomId,"s_builder")).not.toHaveProperty("resultMayPrompt");
  expect(await member(other)).not.toHaveProperty("resultMayPrompt");
  await delegate(other,true);
  await grant(roomId,true,false);
  expect(await member(roomId)).not.toHaveProperty("resultMayPrompt");
  expect(await member(other)).toMatchObject({resultMayPrompt:true});
  expect(JSON.stringify(await member(other))).not.toMatch(/generation|revision|thread|s_turn/);
  const {message}=await owner("/api/conversations/"+roomId+"/send",{text:"Check submission permission"});
  const consent=service.nativeConsent(session,message,"a1");
  expect(consent?.current()).toBe(true);
  await grant(roomId,false,false);
  expect(consent?.current()).toBe(false);
  expect(service.nativeConsent(session,message,"a1")).toBeUndefined();
  expect(await member(roomId)).toMatchObject({resultMayPrompt:true});
  await delegate(roomId,false);
  expect(await member(roomId)).not.toHaveProperty("resultMayPrompt");
});

it("bounds native coordination to the initiating room across edits, revocation and reapproval",async()=>{
  const roomId="room_dev", other=(await owner("/api/rooms",{title:"Other"})).id;
  await owner("/api/rooms/"+other+"/members",{participantId:"p_builder"});
  const {access,grant,start,sessionId,service,session}=await attachCodex([roomId,other]);
  const {message}=await owner("/api/conversations/"+roomId+"/send",{text:"Review locally"});
  expect(service.nativeConsent(session,message)).toBeUndefined();
  const first=await grant(roomId,true);
  await grant(other,false);
  const {consent,call}=start("turn-a",message);
  expect(consent?.tools).toContain("keelbay_plan_set");
  expect(consent?.tools).not.toContain("keelbay_work_submit");
  expect(service.nativeConsent(session,{...message,senderId:"p_builder",source:"agent"})).toBeUndefined();
  expect(service.nativeConsent(session,{...message,conversationId:"dm_s_turn"})).toBeUndefined();
  const requestWork={roomId,objective:"Review",assignee:"s_builder",effect:"local",requiredItems:["result"],idempotencyKey:"request"};
  expect((await call("work_start",{...requestWork,roomId:other})).status).toBe(403);
  const r=await call("work_start",requestWork);
  expect(r.status).toBe(200);
  const {workId}=await r.json() as {workId:string};
  const rejected=await call("work_review",{workId:"not-in-room",attemptId:"old",expectedRevision:1,idempotencyKey:"review",verdict:"approve",reason:"Test"});
  expect(rejected.status).toBe(403);
  const version=await access(roomId);
  const off=await grant(roomId,false);
  expect(off.generation).toBe(first.generation);
  expect(consent?.current()).toBe(false);
  const stale=await request("/api/access/work",auth(),{expectedRevision:started.runtime.modules.roomRevision(roomId),roomId,sessionId,delegate:true,auto:true,accept:true,codex:{enabled:true,revision:version.revision}});
  expect(stale.status).toBe(409);
  expect((await access(roomId)).enabled).toBe(false);
  expect((await grant(roomId,true)).generation).toBe(first.generation);
  expect((await call("work_start",{...requestWork,idempotencyKey:"old"})).status).toBe(403);
  expect((await owner("/api/tools/keelbay_work_get", { workId })).steps[0]).toMatchObject({
    status: "assignment_sent",
    delivery: { state: "submitted" },
  });
  expect((await start("turn-b",message).call("work_start",{...requestWork,idempotencyKey:"new"})).status).toBe(200);
  await owner("/api/rooms/"+roomId+"/members/p_turn/leave",{});
  await owner("/api/rooms/"+roomId+"/members",{participantId:"p_turn"});
  expect((await access(roomId)).enabled).toBe(false);
  expect(service.nativeConsent(session,message)).toBeUndefined();
});

it("rejects native approval changes on unsupported sessions",async()=>{
  const r=await request("/api/access/work",auth(),{expectedRevision:started.runtime.modules.roomRevision("room_dev"),roomId:"room_dev",sessionId:"s_lead",delegate:true,auto:true,accept:true,codex:{enabled:true,revision:"fake"}});
  expect(r.status).toBe(409);
  expect(started.runtime.modules.grant("room_dev","s_lead")).toBeUndefined();
});

async function runningCodex(roomId: string) {
  const day = join(root, "sessions", "2026", "12", "14");
  mkdirSync(day, { recursive: true });
  const path = join(day, "rollout-123-thread.jsonl");
  writeFileSync(path, JSON.stringify({ type: "session_meta", payload: { id: "thread", cwd: root } }) + "\n");
  const old = new Date(Date.now() - 360000);
  utimesSync(path, old, old);
  vi.stubEnv("FAKE_CODEX_TURN_MS", "10000");
  return attachCodex([roomId]);
}

it.each([false, true])("keeps native work private without losing original uploads (auto approval %s)", async approve => {
  const roomId = "room_dev";
  const { grant, sessionId } = await runningCodex(roomId);
  await grant(roomId, approve);
  const { workId, attemptId } = await owner("/api/tools/keelbay_work_start", {
    roomId, objective: "Private statement", assignee: sessionId, effect: "local",
    requiredItems: [{ name: "statement", kind: "file" }], idempotencyKey: "private",
  });
  const { bus } = started.runtime;
  const message = bus.messages.find(m => m.dispatch?.ref === attemptId)!;
  const turn = bus.deliveriesForMessage(message.id)[0]!.submissionId!;
  const token = auth(sessionId, turn);
  const call = (route: string, data?: object) =>
    request("/api/agent/" + sessionId + "/" + route, token, data, { "x-keelbay-turn": turn });
  const post = () => call("send", { roomId, text: "private return", notify: false });
  expect((await post()).status).toBe(403);
  const catalog = await (await call("tools")).json() as {
    revision: string; allowed: string[]; tools: { name: string; inputSchema: { properties: Record<string, unknown> } }[];
  };
  const fields = catalog.tools.find(t => t.name === "keelbay_work_submit")!.inputSchema.properties;
  expect(fields).not.toHaveProperty("candidateReviews");
  expect(fields).not.toHaveProperty("changeRequests");
  expect(fields).not.toHaveProperty("reviewGap");
  expect(fields).toHaveProperty("items");
  const { modules, bindings } = started.runtime;
  const scope = bindings.turnScope(turn)!;
  const dispatch = message.dispatch!.module;
  expect(catalog.revision).toBe(modules.catalogRevision(sessionId, scope.tools(), scope.omitInputs, dispatch));
  expect(catalog.revision).not.toBe(modules.catalogRevision(sessionId, scope.tools(), undefined, dispatch));
  const ordinary = modules.catalog(sessionId, scope.tools(), "agent", scope.omitInputs);
  expect(catalog.revision).not.toBe(ordinary.revision);
  expect(ordinary.tools.find(t => t.name === "keelbay_work_get")?.inputSchema.required).toEqual(["workId"]);
  expect(await (await call("tools?watch=" + ordinary.revision)).json()).toEqual({ revision: catalog.revision });
  expect(await (await call("tools/keelbay_work_get", {})).json()).toMatchObject({
    workId, steps: [{ current: attemptId, submission: { arguments: { workId, attemptId } } }],
  });
  for (const tool of ["room", "work_submit", "artifact_put", "artifact_get", "search"])
    expect(catalog.allowed).toContain("keelbay_" + tool);
  for (const tool of ["send", "inbox", "work_start", "work_accept", "plan_set"])
    expect(catalog.allowed).not.toContain("keelbay_" + tool);
  expect((await call("tools/keelbay_work_start", {})).status).toBe(403);
  expect((await call("tools/keelbay_search", { query: "A17", field: "attachmentText" })).status).toBe(200);
  const data = { conversationId: roomId, name: "private.txt", contentBase64: "QTE3" };
  const original = await call("artifacts/put", data);
  expect(original.status).toBe(200);
  const { artifactId } = await original.json() as { artifactId: string };
  expect(await (await call("artifacts/get", { artifactId })).json()).toMatchObject({ contentBase64: data.contentBase64 });
  const delivered = await call("tools/keelbay_work_submit", {
    workId, attemptId, idempotencyKey: "result", items: [{ name: "statement", kind: "file", artifactId, text: "Private" }],
  });
  expect(await delivered.json()).toMatchObject({ result: { state: "recorded" } });
  expect((await post()).status).toBe(403);
  expect((await call("send", { roomId, text: "check", notify: true })).status).toBe(403);
  expect(bus.messages.some(m => m.source === "agent")).toBe(false);
  expect((await owner("/api/tools/keelbay_work_get", { workId })).state).toBe("awaiting_acceptance");
});

it("revoking worker consent during publication prevents settlement even after immediate reapproval",async()=>{
  const roomId="room_dev";
  const { grant, sessionId } = await runningCodex(roomId);
  await grant(roomId,true,false);
  const {workId,attemptId}=await owner("/api/tools/keelbay_work_start",{roomId,objective:"Check",assignee:sessionId,effect:"local",requiredItems:["result"],idempotencyKey:"check"});
  const msg=started.runtime.bus.messages.find(m=>m.dispatch?.ref===attemptId)!;
  const turn=started.runtime.bus.deliveriesForMessage(msg.id)[0]!.submissionId!;
  const token=auth(sessionId,turn);
  const endpoint="/api/agent/"+sessionId+"/tools/keelbay_work_submit";
  const {Publications}=await import("./modules/publications.js");
  const original=Publications.prototype.prepare;
  const prep=vi.spyOn(Publications.prototype,"prepare").mockImplementationOnce(async function(this:InstanceType<typeof Publications>,...args) {
    const result=await original.apply(this,args);
    await grant(roomId,false,false);
    await grant(roomId,true,false);
    return result;
  });
  const result={workId,attemptId,idempotencyKey:"deliver",items:[{name:"result",text:"checked"}]};
  const send=()=>request(endpoint,token,result,{"x-keelbay-turn":turn});
  const denied=await send();
  expect(prep).toHaveBeenCalledOnce();
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({error:"turn_consent_changed"});
  expect((await owner("/api/tools/keelbay_work_get",{workId})).steps[0].attempt.items).toBeUndefined();
  expect((await send()).status).toBe(403);
  expect(started.runtime.interrupt(sessionId)).toBe(true);
  await vi.waitFor(()=>expect(started.runtime.native[0]!.isRunning(sessionId)).toBe(false),{timeout:4000});
});

it("a small inbox page reads only permitted original payloads and cannot acknowledge a missing or damaged payload", async () => {
  const { bus, store } = started.runtime;
  const send = async (i: number) =>
    owner("/api/conversations/room_dev/send", {
      text: "Entry " + i,
      idempotencyKey: "small-" + i,
      target: { kind: "participant", id: "p_builder" },
    });
  for (let i = 0; i < 8; i++) await send(i);
  const refs = bus.unreadDeliveries("s_builder");
  const source = vi.spyOn(bus.contextSnapshots, "get");
  const inbox = async (limit: number) => request("/api/agent/s_builder/inbox", auth("s_builder"), { limit });
  const page = (await (await inbox(2)).json()) as any;
  expect(page.items.map((m: any) => m.messageId)).toEqual(["msg_small-0", "msg_small-1"]);
  expect(page.remaining).toBe(6);
  expect(source.mock.calls.map(([id]) => id)).toEqual(refs.slice(0, 2).map((r) => r.delivery.id));
  const get = store.readContext.bind(store);
  const broken = refs[3]!.delivery.id;
  for (const missing of [true, false]) {
    source.mockImplementation((id) =>
      id !== broken ? get(id) : missing ? undefined : { ...get(id)!, query: "different original" },
    );
    const response = await inbox(2);
    expect(response.status).toBe(409);
    expect(((await response.json()) as any).error).toBe("delivery_content_unavailable");
    expect(bus.unreadDeliveries("s_builder").map((x) => x.delivery.id)).toEqual(
      refs.slice(2).map((x) => x.delivery.id),
    );
  }
  source.mockRestore();
  expect(((await (await inbox(2)).json()) as any).items.map((m: any) => m.messageId)).toEqual([
    "msg_small-2",
    "msg_small-3",
  ]);
});

it.each(["forward", "open", "materialize"])(
  "file %s preserves restricted origins even without a prior inbox read",
  async (via) => {
    const { modules, store, bus } = started.runtime;
    const roomId = "room_dev",
      author = "s_builder",
      reader = "s_lead",
      third = "s_reviewer";
    const version = "fixture:permission-test";
    const agent = (id: string, path: string, body: object) => request("/api/agent/" + id + "/" + path, auth(id), body);
    const post = (id: string, text: string, artifactIds?: string[]) =>
      agent(id, "send", { roomId, text, notify: false, artifactIds });
    // Pin the policy for this transport-only test. The learning suite covers grant decisions.
    modules.lineage((v, id, room) => v === version && id !== third && room === roomId, "fixture");
    store.provenance.inherit(author, 1, [version], "search");
    const upload = await agent(author, "artifacts/put", {
      name: "private.txt",
      contentBase64: Buffer.from("D-319").toString("base64"),
    });
    const { artifactId } = (await upload.json()) as any;
    expect(artifactId).toBeTruthy();
    expect((await post(author, "Original memo", [artifactId])).status).toBe(200);
    const read = (actor: string, extra = {}) => agent(actor, "artifacts/get", { artifactId, ...extra });
    expect((await read(third)).status).toBe(404);
    expect(store.provenance.prior(reader, 1)).toEqual([]);
    if (via !== "forward") {
      const dir = join(root, "files");
      mkdirSync(dir);
      bus.sessions.get(reader)!.workdir = dir;
      const response = await read(reader, via === "materialize" ? { writeTo: "result.txt" } : {});
      expect(response.status).toBe(200);
      const payload = (await response.json()) as any;
      expect(
        via === "materialize"
          ? readFileSync(join(dir, payload.path), "utf8")
          : Buffer.from(payload.contentBase64, "base64").toString(),
      ).toBe("D-319");
    }
    expect((await post(reader, "Relay D-319", via === "forward" ? [artifactId] : undefined)).status).toBe(200);
    const hits = (actor: string) => modules.call(actor, "keelbay_search", { query: "Relay D-319", roomId }) as any;
    expect((await hits(third)).matches).toHaveLength(0);
    expect((await hits(author)).matches).toHaveLength(1);
    expect((await read(third)).status).toBe(404);
    expect(store.provenance.prior(reader, 1)).toEqual(via === "forward" ? [] : [version]);
  },
);
it.each(["request", "receipt", "implicit"])(
  "links the %s report to the same adoption, once per authenticated receipt turn",
  async (address) => {
    const { modules, bus, bindings, native } = started.runtime;
    const roomId = "room_dev", actor = "s_lead";
    modules.authorize({ expectedRevision: modules.roomRevision(roomId), roomId, sessionId: actor, delegate: true, auto: true, accept: true });
    const { message, deliveries } = await bus.send({
      conversationId: roomId, senderId: "user", target: { kind: "room", id: roomId },
      text: "Audit the warehouse", idempotencyKey: "audit",
    });
    const { workId, attemptId } = await modules.call(actor, "keelbay_work_start", {
      roomId, assignee: "s_builder", objective: "Audit", effect: "local",
      requiredItems: ["result"], idempotencyKey: "start",
    }, undefined, { id: deliveries.find(d => d.recipientSessionId === actor)!.submissionId!, messageId: message.id }) as any;
    await modules.call("s_builder", "keelbay_work_submit", {
      workId, attemptId, items: [{ name: "result", text: "150" }], idempotencyKey: "submit",
    });
    await modules.call(actor, "keelbay_work_get", { workId });
    await modules.call(actor, "keelbay_work_accept", {
      workId, expectedRevision: 1, attemptIds: [attemptId], note: "checked", idempotencyKey: "adopt",
    });
    const { accepted } = await modules.call(actor, "keelbay_work_get", { workId }) as any;
    const receipt = bus.messages.find(m => m.dispatch?.ref === "receipt_" + attemptId)!;
    const turn = bus.deliveriesForMessage(receipt.id)[0]!.submissionId!;
    const session = bus.sessions.get(actor)!;
    // Keep the real delivery and daemon credential. Only the external process
    // reporting which turn is running is simulated in this HTTP test.
    const adapter = Object.assign(native[0]!, { id: session.adapterId });
    vi.spyOn(adapter, "activeTurn").mockReturnValue({ id: turn, messageId: receipt.id, approvalBlocked: undefined });
    bindings.startTurn(session, turn);
    const token = auth(actor, turn);
    const send = (replyToMessageId?: string, key = "one", text = "150 units") =>
      request("/api/agent/" + actor + "/send", token, {
        roomId, notify: false, text, replyToMessageId, idempotencyKey: key,
      }, { "x-keelbay-turn": turn });
    const target = address === "request" ? message.id : address === "receipt" ? receipt.id : undefined;
    const first = await send(target);
    expect(first.status).toBe(200);
    const reply = await first.json() as any;
    expect(reply.message).toMatchObject({
      acceptanceRef: { workId, id: accepted.id }, causalParentIds: [receipt.id], traceId: receipt.traceId,
    });
    const count = bus.messages.length;
    expect(await (await send(target)).json()).toEqual(reply);
    expect((await send(target, "one", "edited")).ok).toBe(false);
    const again = await send(target === message.id ? receipt.id : message.id, "two", "Another rendering");
    expect(again.ok).toBe(false);
    expect(await again.text()).toContain("already_reported");
    expect(bus.messages).toHaveLength(count);
    const other = await owner("/api/conversations/" + roomId + "/send", {
      text: "Separate question", target: { kind: "participant", id: "user" },
    });
    const unrelated = await send(other.message.id, "three", "Separate clarification");
    expect(unrelated.ok).toBe(true);
    expect((await unrelated.json() as any).message.acceptanceRef).toBeUndefined();
    await bus.reviseMessage({ messageId: message.id, actorId: "user", text: "Audit a different day" });
    expect((await send(message.id, "four")).status).toBe(409);
    bindings.endTurn(turn);
    expect((await send(receipt.id, "five")).status).toBe(401);
  },
);


it("respects an addressed-only request without changing normal room routing or re-routing a replay", async () => {
  const { bus } = started.runtime;
  const { message, deliveries } = await owner("/api/conversations/room_dev/send", { text: "Review totals" });
  expect(deliveries.map((d: any) => d.recipientSessionId)).toEqual(["s_lead"]);
  const reply = { text: "Confirmed 487", replyToMessageId: message.id, idempotencyKey: "reply", notify: "addressed" };
  const send = (changes: object) => request("/api/agent/s_builder/send", auth("s_builder"), { ...reply, ...changes });
  const accepted = async (changes: object) => {
    const response = await send(changes);
    expect(response.ok).toBe(true);
    return await response.json() as any;
  };
  const before = structuredClone(bus.listEvents());
  for (const text of [reply.text, "No wake for `@lead`", "@builder", "@unknown"]) {
    const rejected = await send({ text });
    expect(rejected.status).toBe(409);
    expect((await rejected.json() as any).error).toContain("notify_required");
  }
  expect(bus.listEvents()).toEqual(before);
  expect(bus.messages).toHaveLength(1);
  expect(bus.deliveries).toHaveLength(1);
  const quiet = await accepted({ notify: false });
  expect(quiet.message).toMatchObject({ seq: 2, target: { kind: "participant", id: "user" }, causalParentIds: [message.id] });
  expect(quiet.deliveries).toEqual([]);
  const normal = await accepted({ notify: true, idempotencyKey: "ask" });
  expect(normal.deliveries.map((d: any) => d.recipientSessionId)).toEqual(["s_lead"]);
  const named = await accepted({ to: ["reviewer"], idempotencyKey: "review" });
  expect(named.deliveries.map((d: any) => d.recipientSessionId)).toEqual(["s_reviewer"]);
  const normalReply = await accepted({ notify: undefined, idempotencyKey: "normal" });
  expect(normalReply.deliveries.map((d: any) => d.recipientSessionId)).toEqual(["s_lead"]);
  expect((await send({ notify: "false" })).status).toBe(400);
  await owner("/api/rooms/room_dev/wake-mode", { mode: "swarm" });
  const swarm = await accepted({ idempotencyKey: "open" });
  expect(swarm.deliveries).toEqual([]);
  await owner("/api/rooms/room_dev/wake-mode", { mode: "coordinator", coordinatorParticipantId: "p_lead" });
  expect(await accepted({ idempotencyKey: "open" })).toEqual(swarm);
  expect(bus.deliveries).toHaveLength(4);
});

it("uses the same room handles for agent notifications as composer previews", async () => {
  const data = { roomId: "room_dev", text: "请核对。@builder 查收 qa@reviewer.example 和示例 `@reviewer`" };
  const post = async (args: object) => {
    const reply = await request("/api/agent/s_lead/send", auth("s_lead"), { ...data, ...args });
    expect(reply.ok).toBe(true);
    return (await reply.json() as any).deliveries.map((d: any) => d.recipientSessionId);
  };
  expect(await post({})).toEqual(["s_builder"]);
  expect(await post({ notify: false })).toEqual([]);
  expect(await post({ text: "qa@builder.example", to: ["reviewer"] })).toEqual(["s_reviewer"]);
});

it.each([false, true])("shows only the owner's exact recorded input and its inferred outputs without publishing or acknowledging them (source interrupted: %s)", async interrupted => {
  const { bus, native, store } = started.runtime;
  const { sessionId } = await attachCodex(["room_dev"]);
  // Registration queues a real native read. Drain it before installing
  // the in-memory transcript so it cannot race the owner-only HTTP reads.
  await started.runtime.syncNative(sessionId);
  vi.spyOn(native[0]!, "readiness").mockResolvedValue({ ready: true });
  vi.spyOn(native[0]!, "inject").mockResolvedValue({ ok: true, proof: "submitted" });
  const result = await bus.send({
    conversationId: "room_dev", senderId: "user", target: { kind: "participant", id: "p_turn" },
    text: "Check the original", idempotencyKey: "scope",
  });
  const d = result.deliveries[0]!;
  const path = "/api/deliveries/" + d.id + "/native";
  const status = async (credential?: string, suffix = "") => (await request(path + suffix, credential)).status;
  expect(await status(auth())).toBe(404);
  const query = bus.contextSnapshots.get(d.id)!.query;
  const event = (kind: "input" | "output", nativeEventId: string, text: string) => ({
    kind, nativeEventId, text, nativeTime: "2026-12-16T03:45:00Z",
  });
  const rows = bus.recordNativeRead(sessionId, "codex-native", {
    cursor: 5, version: "origin", source: "fixture",
    observations: [event("output","before","private before"), event("input","input",query),
      event("output","answer","only the owner sees 862"), event("input","different","not this question"),
      event("output","after","private after")],
  });
  if (interrupted) {
    // The fixture has no transcript on disk. Reconcile explicitly to test
    // this independent background event, then take a stable baseline.
    const index = bus.events.length;
    await started.runtime.syncNative(sessionId);
    expect(bus.events.slice(index)).toMatchObject([
      { eventType: "NativeSyncChanged", entityId: sessionId, payload: { state: "interrupted" } },
    ]);
  }
  expect(await status()).toBe(401);
  expect(await status(auth("s_builder"))).toBe(403);
  expect(await status(auth(), "?after=" + encodeURIComponent(rows.at(-1)!.id))).toBe(404);
  const state = () => [bus.messageCount, bus.deliveries.length, bus.events.length, bus.receipts.length,
    store.submissions.history(d.id).length];
  const before = state();
  const record = await owner(path);
  expect(record.input).toMatchObject({ text: query, correlation: "exact", correlatedDeliveryId: d.id });
  expect(record.events).toEqual([JSON.parse(JSON.stringify(rows[2]))]);
  expect(record.events[0].correlation).toBe("inferred");
  expect(JSON.stringify(await owner("/api/snapshot"))).not.toContain("only the owner sees 862");
  expect(state()).toEqual(before);
  expect(bus.receiptsForDelivery(d.id).some(r => r.proofLevel === "agent_ack")).toBe(false);
  expect(await status(auth(), "?saved=1")).toBe(404);
  bus.recordNativeRead(sessionId, "codex-native", {
    cursor: 2, version: "replacement", source: "fixture",
    observations: [event("input","input",query),event("output","answer","another version")],
  });
  const conflict = await request(path, auth());
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toEqual({ error: "native_source_changed" });
  expect(await status(auth("s_builder"), "?saved=1")).toBe(403);
  expect(await owner(path+"?saved=1")).toEqual({ ...record, previousSource: true });
  bus.updateSession({ sessionId, archived: true });
  expect(await status(auth(), "?saved=1")).toBe(404);
  expect(await status(auth())).toBe(404);
  bus.updateSession({ sessionId, archived: false });
  expect(await status(auth())).toBe(404);
});

it("lists exact room attachment receipts without crediting file reads, widening a grant or following edited text", async () => {
  const roomId = "room_dev",
    worker = "s_builder";
  const agent = async (name: string, args: object, actor = worker) =>
    started.runtime.modules.call(actor, "keelbay_" + name, args) as Promise<any>;
  const files = [];
  for (let i = 0; i < 13; i++) {
    const f = await owner("/api/artifacts", {
      name: "Dec.csv",
      conversationId: roomId,
      mime: "text/csv",
      contentBase64: Buffer.from("row" + i + "-private").toString("base64"),
    });
    files.push(f);
  }
  const { message } = await owner("/api/conversations/" + roomId + "/send", {
    text: "Find invoice batch AX813",
    artifactIds: files.map((f) => f.id),
    target: { kind: "participant", id: "user" },
  });
  const {
    matches: [hit],
  } = await agent("search", { query: "AX813", roomId });
  const { ref } = hit;
  expect(hit.attachmentCount).toBe(13);
  expect(JSON.stringify(hit)).not.toContain("Dec.csv");
  const db = new DatabaseSync(started.runtime.paths.db, { readOnly: true });
  const count = () => Number(db.prepare("SELECT count(*) AS n FROM read_receipts").get()?.n);
  try {
    const before = count();
    const read = (attachmentOffset: number) => agent("read", { ref, attachmentOffset });
    const first = await read(0);
    expect(first.nextAttachmentOffset).toBe(12);
    const second = await read(first.nextAttachmentOffset);
    expect(second.nextAttachmentOffset).toBeNull();
    expect(second.messageId).toBe(message.id);
    expect(second.revision).toBe(1);
    expect(second.text).toBeUndefined();
    expect([...first.attachments, ...second.attachments]).toEqual(
      files.map((f) => ({
        name: f.originalName,
        artifactId: f.id,
        version: f.version,
        byteSize: f.byteSize,
        mime: f.mime,
        hash: f.hash,
      })),
    );
    expect(JSON.stringify(first)).not.toMatch(/storageKey|createdBy|contentBase64|row0-private/);
    await expect(agent("read", { ref, attachmentOffset: 0, offset: 0 })).rejects.toThrow();
    await expect(read(13)).rejects.toThrow();
    await expect(agent("read", { ref, attachmentOffset: 0 }, "s_reviewer")).rejects.toThrow();
    // A paired connection to this very member cannot bypass the restricted
    // catalog by sending the full parameter directly to the module.
    expect(() =>
      started.runtime.modules.call(worker, "keelbay_read", { ref, attachmentOffset: 0 }, undefined, undefined, {
        id: "external",
        mayResume: true,
      }),
    ).toThrow("unavailable");
    expect(count()).toBe(before);
    const text = await agent("read", { ref });
    expect(text.text).toBe(message.parts[0].text);
    expect(text.attachments).toBeUndefined();
    expect(count()).toBe(before + 1);
    const {
      matches: [selected],
    } = await agent("search", { roomId, query: "AX813", forHandoff: true }, "user");
    expect(selected.attachmentCount).toBeUndefined();
    const selection = { source: roomId, recipient: worker, objective: "Check the note", refs: [selected.ref] };
    const { preview } = await agent("context_preview", selection, "user");
    const grant = await agent("context_grant", { selection, preview, idempotencyKey: "excerpt" }, "user");
    const {
      matches: [excerpt],
    } = await agent("search", { query: "", handoffId: grant.id });
    expect(excerpt.attachmentCount).toBeUndefined();
    const fromHandoff = await agent("read", { ref: excerpt.ref });
    expect(fromHandoff.text).toBe(text.text);
    expect(JSON.stringify(fromHandoff)).not.toContain("Dec.csv");
    await expect(agent("read", { ref: excerpt.ref, attachmentOffset: 0 })).rejects.toThrow("unavailable");
    await owner("/api/messages/" + message.id + "/revise", { text: "Correction to AX813" });
    await expect(read(12)).rejects.toThrow();
    const next = (await agent("search", { query: "AX813", roomId })).matches[0];
    const updated = await agent("read", { ref: next.ref, attachmentOffset: 12 });
    expect(updated.revision).toBe(2);
    expect(updated.attachments).toEqual(second.attachments);
    const args = { conversationId: roomId, participantId: "p_builder" };
    await started.runtime.bus.leaveRoom(args);
    await started.runtime.bus.joinRoom(args);
    await expect(agent("read", { ref: next.ref, attachmentOffset: 12 })).rejects.toThrow();
    expect((await agent("search", { query: "AX813", roomId })).matches).toEqual([]);
    expect(started.runtime.bus.deliveries).toHaveLength(0);
  } finally {
    db.close();
  }
});

it("keeps an empty list distinct from inaccessible attachments and does not search filenames as prose", async () => {
  const roomId = "room_dev";
  const invoke = (name: string, args: object) => owner("/api/tools/keelbay_" + name, args);
  const post = async (text: string, artifactIds: string[]) => {
    await owner("/api/conversations/" + roomId + "/send", {
      text,
      artifactIds,
      target: { kind: "participant", id: "user" },
    });
    const { matches } = await invoke("search", { roomId, query: text });
    return invoke("read", { ref: matches[0].ref, attachmentOffset: 0 });
  };
  expect(await post("TX90811", [])).toMatchObject({
    attachments: [],
    attachmentCount: 0,
    nextAttachmentOffset: null,
  });
  const { id: other } = await owner("/api/rooms", { title: "Elsewhere" });
  const file = await owner("/api/artifacts", {
    name: "YX72219.csv",
    conversationId: roomId,
    contentBase64: Buffer.from("hidden").toString("base64"),
  });
  const visible = await post("TX90812", [file.id]);
  expect(visible.attachments).toMatchObject([{ name: file.originalName }]);
  // An older database may have a post referencing a file from another room.
  const bus = started.runtime.bus;
  bus.restoreArtifact({ ...bus.artifacts.get(file.id)!, conversationId: other });
  const missing = await invoke("read", { ref: visible.ref, attachmentOffset: 0 });
  expect(missing.attachments).toEqual([{ unavailable: true }]);
  expect(JSON.stringify(missing)).not.toContain("YX72219");
  expect((await invoke("search", { roomId, query: "YX72219" })).matches).toEqual([]);
});

it("rejects a foreign attachment at preview and intake and keeps restored receipts from granting file access", async () => {
  const bus = started.runtime.bus;
  const roomId = "room_dev", path = "/api/conversations/" + roomId;
  const { id: other } = await owner("/api/rooms", { title: "Private" });
  const upload = (conversationId: string) => owner("/api/artifacts", {
    name: "terms.csv", conversationId, contentBase64: Buffer.from("invoice,875").toString("base64"),
  });
  const wrong = await upload(other);
  const right = await upload(roomId);
  const body = {
    text: "publication check", target: { kind: "participant", id: "p_builder" },
    artifactIds: [right.id, wrong.id], idempotencyKey: "scope",
  };
  const state = () => [bus.messageCount, bus.deliveries.length, bus.events.length, bus.artifactSnapshot().artifactCursor];
  const before = state();
  for (const route of ["/preview", "/send"]) {
    const rejected = await request(path + route, auth(), await reviewedPost(base + path + route, body, { authorization: auth() }));
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ error: "attachment_unavailable" });
    expect(state()).toEqual(before);
    expect(bus.artifacts.get(right.id)?.sourceMessageId).toBeUndefined();
  }
  const exact = { ...body, artifactIds: [right.id] };
  const preview = await owner(path + "/preview", exact);
  expect(preview.snapshot.query).toContain(right.id);
  const { message } = await owner(path + "/send", exact);
  expect((await owner(path + "/send", exact)).message.id).toBe(message.id);
  const agent = (action: string, input: object) =>
    request("/api/agent/s_builder/" + action, auth("s_builder"), input);
  const read = (artifactId: string) => agent("artifacts/get", { artifactId });
  const inbox = async () => (await agent("inbox", { acknowledge: false })).json();
  expect((await read(wrong.id)).status).toBe(404);
  expect((await read(right.id)).status).toBe(200);
  expect(await inbox()).toMatchObject({ items: [{ messageId: message.id }] });
  // Reconstruct two possible old records. The submitted context is frozen.
  const original = bus.artifacts.get(right.id)!;
  for (const change of [{ conversationId: other }, { version: original.version + 1 }]) {
    bus.restoreArtifact({ ...original, ...change });
    expect((await read(right.id)).status).toBe(404);
    expect(await inbox()).toMatchObject({ items: [] });
    expect(bus.getMessage(message.id)).toEqual(message);
  }
  bus.restoreArtifact(original);
  expect((await read(right.id)).status).toBe(200);
  expect(await inbox()).toMatchObject({ items: [{ messageId: message.id }] });
  expect(bus.deliveries).toHaveLength(1);
});
