#!/usr/bin/env node
// Isolated ACP peer for process, binding and submission tests. Never read
// the real user's configuration, credentials or transcript.
import { appendFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";
const home = process.env.FAKE_AGY_HOME;
if (!home) process.exit(2);
if (process.argv[2] === "usage" && process.argv[3] === "--json") {
  const privateText = "private-account-reply";
  appendFileSync(join(home, "checks"), JSON.stringify(process.argv.slice(2)) + "\n");
  if (process.env.FAKE_AGY_USAGE === "fail") {
    process.stderr.write(privateText);
    process.exit(1);
  }
  console.log(JSON.stringify({
    status: "SUCCESS", num_turns: 0, response: privateText,
    command: { name: "usage", data: { groups: [{ name: privateText, buckets: [{
      id: "gemini-weekly", window: "weekly", remaining_fraction: 0,
      reset_time: new Date(Date.now() + 86400000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    }] }] } },
  }));
  process.exit(0);
}
if (process.argv[2] !== "acp") process.exit(2);
const mode = process.env.FAKE_AGY_MODE ?? "ok";
const trace = (data) => appendFileSync(join(home, "events"), JSON.stringify(data) + "\n");
const send = (data) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n");
let sessionId, path, client;
async function attach(mcp) {
  const child = spawn(mcp.command, mcp.args, { stdio: ["pipe", "pipe", "ignore"] });
  client = child;
  const send = (v) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...v }) + "\n");
  send({
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture", version: "1" } },
  });
  const lines = createInterface({ input: child.stdout });
  let instructions;
  for await (const line of lines) {
    const o = JSON.parse(line);
    if (o.id === 1) {
      instructions = o.result.instructions;
      send({ method: "notifications/initialized" });
      send({ method: "tools/list", id: 2 });
    }
    if (o.id === 2) {
      const tools = o.result.tools;
      trace({
        event: "catalog", instructions, names: tools.map(t => t.name),
        sendFields: Object.keys(tools.find(t => t.name === "keelbay_send")?.inputSchema.properties ?? {}),
        submitDescription: tools.find(t => t.name === "keelbay_work_submit")?.description,
      });
      return;
    }
  }
  throw Error("no tool list");
}
const append = (type, content) =>
  appendFileSync(
    path,
    JSON.stringify({
      step_index: type === "USER_INPUT" ? 2 : 3,
      created_at: new Date().toISOString(),
      type,
      status: "DONE",
      content,
    }) + "\n",
  );
trace({ event: "launch", args: process.argv.slice(2), pid: process.pid });
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params, result } = JSON.parse(line);
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: mode !== "unsupported" } } });
  } else if (method === "session/load") {
    sessionId = params.sessionId;
    path = join(home, "brain", sessionId, ".system_generated/logs/transcript_full.jsonl");
    trace({ event: "load", ...params });
    send({
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old reply" } },
      },
    });
    if (process.env.FAKE_AGY_ATTACH === "1") await attach(params.mcpServers[0]);
    if (mode === "race") append("USER_INPUT", "Another writer");
    if (mode === "config") writeFileSync(join(process.cwd(), ".agents/mcp_config.json"), "owner changed it");
    if (mode === "delay") await new Promise((resolve) => setTimeout(resolve, 350));
    if (mode === "unavailable") send({ id, error: { code: -32000, message: "Authentication required" } });
    else if (mode !== "silent") send({ id, result: {
      sessionId: mode === "wrong" ? "other" : sessionId,
      models: { currentModelId: "default", availableModels: [{ modelId: "default" }, { modelId: "selected" }] },
    } });
  } else if (method === "session/set_model") {
    trace({ event: "select", ...params });
    if (mode === "decline-model") send({ id, error: { code: -32601, message: "unsupported" } });
    else if (mode === "delay-model") {
      await new Promise(resolve => setTimeout(resolve, 120));
      send({ id, result: {} });
    } else send({ id, result: {} });
  } else if (method === "session/prompt") {
    const text = params.prompt[0].text;
    trace({ event: "prompt", sessionId, text });
    if (mode === "crash") {
      process.stderr.write("ENOSPC" + "x".repeat(6000) + " ECONNRESET private-prompt\n", () => process.exit(1));
      continue;
    }
    append("USER_INPUT", "<USER_REQUEST>\n" + (mode === "foreign" ? "wrong" : text) + "\n</USER_REQUEST>");
    if (mode === "lost") process.exit(1);
    if (mode.startsWith("stop-")) {
      const reason = mode.slice("stop-".length);
      if (reason !== "auth") send({ id: 2, error: { code: -32000, message: "stale session/load error" } });
      send({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Individual quota reached. Authentication required." },
      } } });
      if (reason === "auth") send({ id: 3, error: { code: -32000, message: "private-account-reply" } });
      else send({ id: 3, result: { stopReason: reason } });
      continue;
    }
    if (mode === "wait" || mode === "foreign") continue;
    const request = {
      sessionUpdate: "tool_call",
      toolCallId: "c1",
      title: "MCP Tool keelbay_room",
      rawInput: {
        ServerName: mode === "spoof" ? "other" : "keelbay",
        ToolName: mode === "bad" ? "run_shell" : "keelbay_room",
        Arguments: {},
      },
    };
    send({ method: "session/update", params: { sessionId, update: request } });
    if (mode === "changed") request.rawInput.Arguments = { roomId: "elsewhere" };
    send({
      id: 7,
      method: "session/request_permission",
      params: {
        sessionId: mode === "mismatch" ? "other" : sessionId,
        toolCall: request,
        options: [
          { kind: "allow_always", optionId: "forever" },
          ...(mode === "persistent" ? [] : [{ kind: "allow_once", optionId: "once" }]),
        ],
      },
    });
  } else if (id === 7) {
    trace({ event: "permission", ...result.outcome });
    if (result.outcome.optionId === "once") append("PLANNER_RESPONSE", "Checked by " + sessionId);
    send({ id: 3, result: { stopReason: result.outcome.optionId === "once" ? "end_turn" : "cancelled" } });
  } else if (method === "session/cancel") {
    trace({ event: "cancel", sessionId });
    send({ id: 3, result: { stopReason: "cancelled" } });
  }
}

client?.stdin.end();
