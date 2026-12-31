// A deterministic native turn keeps the real adapter open while three MCP
// processes exercise the production protocol. No external model or profile.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { NativeTurnAdapter, codexCli, codexDialect } from "@keelbay/adapters";
import { startServer } from "../packages/daemon/src/server.ts";
import { fixtureRequest } from "./fixture-http.ts";

const root = mkdtempSync(join(tmpdir(), "keelbay-discovery-"));
const home = (process.env.KEELBAY_HOME = join(root, "daemon"));
process.env.CODEX_HOME = root;
process.env.FAKE_CODEX_MODE = "ok";
process.env.FAKE_CODEX_TURN_MS = "60000";
const local = (path) => fileURLToPath(new URL(path, import.meta.url));
const fake = local("../packages/adapters/src/native/fixtures/fake-codex.mjs");
const launcher = local("../packages/mcp/bin/keelbay-mcp.mjs");
const day = join(root, "sessions", "2026", "12", "14");
mkdirSync(day, { recursive: true });
const path = join(day, "rollout-123-thread.jsonl");
writeFileSync(path, JSON.stringify({ type: "session_meta", payload: { id: "thread", cwd: root } }) + "\n");
const old = new Date(Date.now() - 360000);
utimesSync(path, old, old);
const clients = [];
let started;
try {
  started = await startServer(0, {
    seedDemo: true,
    native: (onTurnEnd, mcp) => [
      new NativeTurnAdapter({
        id: "codex-native",
        cli: { ...codexCli, binary: async () => fake },
        dialect: codexDialect(join(root, "sessions")),
        mcp,
        onTurnEnd,
      }),
    ],
  });
  const base = "http://127.0.0.1:" + started.port;
  const { runtime } = started;
  const api = async (path, body) => {
    const res = await fixtureRequest(
      base + "/api/" + path,
      body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {},
    );
    const data = await res.json();
    assert(res.ok, JSON.stringify(data));
    return data;
  };
  const connect = async (id, turn) => {
    const client = new Client({ name: "keelbay-scope-check", version: "1.0.0" });
    clients.push(client);
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [launcher, "--daemon", base, "--home", home, "--session", id, ...(turn ? ["--turn", turn] : [])],
        cwd: root,
      }),
    );
    const tools = (await client.listTools()).tools;
    const list = tools.find((t) => t.name === "keelbay_work_list");
    assert(list.inputSchema.required.includes("roomId"));
    assert(!tools.some(t => t.name === "keelbay_work_overview"));
    assert(list.inputSchema.properties.includeRoom && list.inputSchema.properties.beforeWorkId);
    return async (op, args, denied = false) => {
      const res = await client.callTool({ name: "keelbay_" + op, arguments: args });
      const value = res.content[0].text;
      assert.equal(!!res.isError, denied, op + " " + value);
      if (denied) return assert.match(value, /unavailable/);
      return JSON.parse(value);
    };
  };
  const roomId = "room_dev",
    sessionId = "s_turn";
  const { bus } = runtime;
  bus.registerSession({
    session: {
      id: sessionId,
      alias: "turn",
      displayName: "Coordinator",
      workdir: root,
      adapterId: "codex-native",
      nativeIdentity: "thread",
      provider: "codex",
      harness: "cli",
      host: "terminal",
      communicationEnabled: true,
    },
    participantId: "p_turn",
  });
  await api("rooms/" + roomId + "/members", { participantId: "p_turn" });
  await api("rooms/" + roomId + "/wake-mode", { mode: "coordinator", coordinatorParticipantId: "p_turn" });
  const access = await api("rooms/" + roomId + "/access");
  const seat = access.codex.find((c) => c.sessionId === sessionId);
  await api("access/work", {
    expectedRevision: access.revision,
    roomId,
    sessionId,
    delegate: true,
    auto: true,
    accept: true,
    codex: { enabled: true, revision: seat.revision },
  });
  const text = "查一下 A17 的应退余额，先不要实际退款。";
  const { message, deliveries } = await api("conversations/" + roomId + "/send", { text });
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].recipientSessionId, sessionId);
  const [lead, worker, observer] = await Promise.all([
    connect(sessionId, deliveries[0].submissionId),
    connect("s_builder"),
    connect("s_reviewer"),
  ]);
  const { workId, attemptId } = await lead("work_start", {
    roomId,
    objective: "internal A17 account 321",
    assignee: "@builder",
    effect: "local",
    requiredItems: ["balance"],
    idempotencyKey: "a17",
  });
  const scope = { roomId, includeRoom: true };
  const list = () => observer("work_list", scope);
  const summary = async (state) => {
    const data = await list();
    assert.deepEqual(data, [
      {
        access: "summary",
        owner: sessionId,
        ownerAlias: "turn",
        workId,
        state,
        request: { messageId: message.id, revision: message.revision, excerpt: text },
      },
    ]);
    console.log(JSON.stringify(data[0]));
  };
  const check = async () => {
    const before = await api("tools/keelbay_work_evidence", { workId });
    const count = bus.deliveries.length;
    assert.deepEqual(await observer("work_list", { roomId }), []);
    await observer("work_get", { workId }, true);
    await observer("work_open", { workId, attemptId, ref: "output:" + attemptId + "/balance" }, true);
    assert.deepEqual((await api("tools/keelbay_work_evidence", { workId })).reads, before.reads);
    assert.equal(bus.deliveries.length, count);
  };
  await summary("working");
  await check();
  for (const [action, status] of [
    ["pause", "paused"],
    ["resume", "working"],
  ]) {
    await lead("work_control", {
      workId,
      action,
      reason: "private check",
      expectedRevision: 1,
      idempotencyKey: action,
    });
    await summary(status);
  }
  assert.equal((await worker("work_get", { workId })).steps[0].attempt.id, attemptId);
  await worker("work_submit", {
    workId,
    attemptId,
    items: [{ name: "balance", text: "Internal balance 8.98" }],
    idempotencyKey: "result",
  });
  await summary("awaiting_acceptance");
  const result = await lead("work_get", { workId });
  assert.equal(result.steps[0].attempt.items[0].text, "Internal balance 8.98");
  await lead("work_accept", {
    workId,
    expectedRevision: 1,
    attemptIds: [attemptId],
    note: "check 8.98",
    idempotencyKey: "accept",
  });
  await summary("completed");
  await check();
  assert.equal(bus.deliveries.filter((d) => d.recipientSessionId === "s_reviewer").length, 0);
  await api("rooms/" + roomId + "/members/p_reviewer/leave", {});
  assert.deepEqual(await list(), []);
  await api("rooms/" + roomId + "/members", { participantId: "p_reviewer" });
  assert.deepEqual(await list(), []);
  console.log(
    JSON.stringify({
      original: result.steps[0].attempt.items[0].text,
      observerReads: 0,
      observerWakes: 0,
      afterRejoin: 0,
      host: "fixture",
      mcpProcesses: 3,
    }),
  );
} finally {
  await Promise.allSettled(clients.map((c) => c.close()));
  if (started) {
    if (started.runtime.native[0].isRunning("s_turn")) started.runtime.interrupt("s_turn");
    const closed = once(started.server, "close");
    started.server.closeAllConnections();
    started.server.close();
    await closed;
  }
  rmSync(root, { recursive: true, force: true });
}
