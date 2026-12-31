// Exercise the production browser merge against a real authenticated daemon.
// Compare values and evidence against fresh reads, including out-of-window records.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../packages/daemon/src/server.ts";
import { fixtureRequest } from "./fixture-http.ts";
import { mergeWindow, windowRequest } from "../apps/web/src/history-window.ts";
import { credentialPath } from "../packages/mcp/src/local.ts";
const home = (process.env.KEELBAY_HOME = mkdtempSync(join(tmpdir(), "keelbay-snapshot-")));
const start = () => startServer(0, { seedDemo: true, native: () => [] });
let running = await start();
const stop = async () => {
  const { server } = running;
  server.closeAllConnections();
  const closed = once(server, "close");
  server.close();
  await closed;
};
const room = "room_dev",
  member = "s_builder";
const url = () => "http://127.0.0.1:" + running.port;
async function api(path, body) {
  const res = await fixtureRequest(
    url() + "/api/" + path,
    body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {},
  );
  const json = await res.json();
  assert(res.ok, json.error);
  return json;
}
const request = (key, to = "user") =>
  api("conversations/" + room + "/send", {
    idempotencyKey: key,
    text: "确认明细 " + key,
    target: { kind: "participant", id: to },
  });
function compare(view, fresh) {
  for (const field of ["messages", "deliveries", "receipts", "artifacts", "artifactCursor"]) assert.deepEqual(view[field], fresh[field], field);
  for (const field of ["contexts", "events", "history", "runtimes", "memberships", "cursor", "lastEventSeq"])
    assert.deepEqual(view[field], fresh[field], field);
}
try {
  const token = readFileSync(credentialPath(home, url(), member), "utf8").trim();
  const fresh = () => api("snapshot");
  let view = await fresh();
  const advance = async (label, earlier, compareNew = true) => {
    const delta = await api("snapshot", windowRequest(view, earlier));
    const merged = mergeWindow(view, delta);
    assert(merged, label);
    if (compareNew) compare(merged, await fresh());
    view = merged;
    console.log(
      JSON.stringify({
        stage: label,
        received: delta.messages.length,
        retained: delta.base ? merged.messages.length - delta.messages.length : 0,
        total: view.messages.length,
        events: delta.events.length,
      }),
    );
    return delta;
  };
  for (const [auth, status] of [
    [null, 401],
    [token, 403],
  ]) {
    const r = await fetch(url() + "/api/snapshot", {
      method: "POST",
      headers: auth ? { authorization: "Bearer " + auth } : {},
      body: JSON.stringify({ ...windowRequest(view), inspectMessage: "msg_private" }),
    });
    assert.equal(r.status, status);
  }
  const { runtime } = running;
  await runtime.bus.reportExecution(member, "running");
  const old = await request("late", "p_builder");
  const d = old.deliveries[0];
  assert.equal(d.state, "queued");
  await advance("queued");
  for (let i = 0; i < 105; i++) await request("log" + i);
  await advance("pending outside recent history");
  assert(view.messages.some((x) => x.id === old.message.id));
  await runtime.bus.markSessionReady(member);
  await advance("terminal delivery leaves standard window");
  assert(!view.messages.some((x) => x.id === old.message.id));
  const select = (id) => api("snapshot", { ...windowRequest(view), inspectMessage: id });
  const detail = await select(old.message.id);
  assert.equal(detail.messages.length, 0);
  assert.deepEqual(detail.history, view.history);
  assert.deepEqual(detail.inspection.messages.map(m => m.id), [old.message.id]);
  assert.deepEqual(detail.inspection.deliveries.map(d => d.id), [d.id]);
  assert(detail.inspection.receipts.every(r => r.deliveryId === d.id));
  assert(!Object.hasOwn(detail.inspection.contexts[d.id], "query"));
  const shown = mergeWindow(view, detail);
  compare(shown, await fresh());
  const missing = await select("missing");
  assert.equal(missing.inspection.id, "missing");
  assert.deepEqual(missing.inspection.messages, []);
  assert.deepEqual(missing.inspection.deliveries, []);
  const current = await select(view.messages.at(-1).id);
  assert.equal(current.inspection, undefined);
  assert.equal(mergeWindow(shown, current).inspection, undefined);
  console.log(JSON.stringify({ inspected: 1, visible: view.messages.length, missing: 0 }));
  await advance("load 50", room, false);
  await advance("load remainder", room, false);
  assert.equal(view.messages.length, 106);
  const matchHistory = async () => {
    const history = await api("conversations/" + room + "/messages?limit=500");
    for (const k of ["deliveries", "messages", "receipts"]) assert.deepEqual(view[k], history[k], k);
    assert.deepEqual(view.contexts, history.contexts);
  };
  await matchHistory();
  const pageRead = runtime.bus.messagePage.bind(runtime.bus);
  let reads = 0;
  runtime.bus.messagePage = (...args) => {
    reads++;
    return pageRead(...args);
  };
  const unchanged = await advance("cache hit", undefined, false);
  runtime.bus.messagePage = pageRead;
  assert.equal(reads, 0, "an unchanged window must not decode entire pages again");
  assert.equal(unchanged.messages.length, 0);
  const badBase = { ...view, messages: view.messages.slice(1) };
  assert.equal(mergeWindow(badBase, unchanged), undefined);
  const repeated = { ...view, messages: [view.messages[1], ...view.messages.slice(1)] };
  assert.equal(mergeWindow(repeated, unchanged), undefined);
  const contents = await api("deliveries/" + d.id + "/context");
  assert(contents.query.includes("确认明细 late"));
  await api("messages/" + old.message.id + "/revise", { text: "使用新版本" });
  assert.equal((await advance("old revision", undefined, false)).messages.length, 1);
  const inbox = await api("agent/" + member + "/inbox", { limit: 1 });
  assert.equal(inbox.items[0].content, contents.query);
  assert.equal((await advance("agent acknowledgement", undefined, false)).messages.length, 1);
  assert(view.receipts.some((r) => r.proofLevel === "agent_ack" && r.deliveryId === d.id));
  await matchHistory();
  const beforeChanges = windowRequest(view);
  for (let i = 0; i < 435; i++) runtime.bus.moduleChanged("work", "update" + i, room);
  const overflow = await advance("old events trimmed", undefined, false);
  assert.deepEqual(view.events, (await fresh()).events);
  assert.equal(overflow.events.length, 400);
  for (let i = 0; i < 4150; i++) runtime.bus.historyChanges.touch("shift-" + i);
  assert.equal((await api("snapshot", beforeChanges)).base, undefined);
  await advance("invalidated cursor");
  const first = await request("one-read", "p_builder");
  const second = await request("still-unread", "p_builder");
  await advance("two delivered");
  const oldBase = windowRequest(view);
  const page = await api("agent/" + member + "/inbox", { limit: 1 });
  assert.equal(page.items[0].messageId, first.message.id);
  const confirmed = await advance("acknowledging an earlier delivery preserves order");
  assert.equal(confirmed.messages.length, 1);
  assert.equal(mergeWindow(view, confirmed), undefined);
  assert(!view.receipts.some((r) => r.deliveryId === second.deliveries[0].id && r.proofLevel === "agent_ack"));
  assert.notDeepEqual(oldBase.cursor, view.cursor);
  const upload = name => api("artifacts", { name, conversationId: room, contentBase64: "YWJj" });
  const attach = (key, ...files) => api("conversations/" + room + "/send", {
    text: "核对版本", target: { kind: "participant", id: "user" }, idempotencyKey: key,
    artifactIds: files.map(file => file.id),
  });
  const f1 = await upload("first.md");
  const registered = await advance("registered without a message");
  assert.deepEqual(registered.artifacts, [f1]);
  const baseFiles = view;
  const hit = await advance("unchanged catalog");
  assert.deepEqual(hit.artifacts, []);
  assert.equal(view.artifacts, baseFiles.artifacts);
  assert.equal(mergeWindow({ ...view, artifacts: [] }, hit), undefined);
  const f2 = await upload("next.md"), f3 = await upload("next.md");
  const linked = await attach("claim", f3, f2, f1);
  const links = await advance("reverse link order");
  assert.deepEqual(links.artifacts.map(f => f.id), [f1.id, f2.id, f3.id]);
  assert(links.artifacts.every(f => f.sourceMessageId === linked.message.id));
  assert.equal(mergeWindow(baseFiles, { ...links, artifacts: links.artifacts.slice(0, 2) }), undefined);
  assert.equal(mergeWindow(baseFiles, { ...links, artifacts: [links.artifacts[1], ...links.artifacts] }), undefined);
  assert.equal(mergeWindow(baseFiles, { ...links, artifactBase: { ...links.artifactBase, revision: links.artifactBase.revision + 1 } }), undefined);
  await attach("again", f2);
  assert.deepEqual((await advance("reused file")).artifacts, []);
  const { artifactRevision, ...olderRequest } = windowRequest(view);
  const oldClient = await api("snapshot", olderRequest);
  assert.deepEqual(oldClient.artifacts, view.artifacts);
  assert.equal(oldClient.artifactBase, undefined);
  const future = await api("snapshot", { ...olderRequest, artifactRevision: artifactRevision + 1 });
  assert.deepEqual(future.artifacts, view.artifacts);
  assert.equal(future.artifactBase, undefined);
  const saved = windowRequest(view);
  await stop();
  running = await start();
  const obsolete = await api("snapshot", { ...saved, inspectMessage: old.message.id });
  assert.equal(obsolete.inspection, undefined);
  const reset = await advance("new instance");
  assert.notEqual(reset.cursor.instance, saved.cursor.instance);
  assert.equal(reset.base, undefined);
  assert.equal(reset.artifacts.length, 3);
  assert.equal(reset.artifactBase, undefined);
  assert.equal((await api("deliveries/" + d.id + "/context")).query, contents.query);
  const again = await request("log104");
  assert.equal(again.message.id, "msg_log104");
  assert.equal(running.runtime.bus.messageCount, 110);
  await advance("idempotent replay");
} finally {
  await stop();
  rmSync(home, { recursive: true, force: true });
}
