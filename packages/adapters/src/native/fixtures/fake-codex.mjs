#!/usr/bin/env node
// A stand-in for `codex exec --json … resume <id> -` that writes a real-format rollout transcript.
// FAKE_CODEX_MODE: ok (default) | fail (turn.failed) | crash (exits before starting) | silent (never starts) | writer (active writer conflict)
// FAKE_CODEX_ARGS_LOG: append argv as one JSON line per turn.
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const mode = process.env.FAKE_CODEX_MODE ?? "ok";
if (argv[0] === "app-server") await appServer();
if (argv[0] === "queue") {
  const thread = argv[argv.indexOf("--thread") + 1];
  process.stdout.write(`Queued message fake-queue-1 for thread ${thread}.\n`);
  process.exit(0);
}
const id = argv[argv.indexOf("resume") + 1];
const root = join(process.env.CODEX_HOME, "sessions");
const delay = Number(process.env.FAKE_CODEX_TURN_MS ?? 50);
if (process.env.FAKE_CODEX_ARGS_LOG) appendFileSync(process.env.FAKE_CODEX_ARGS_LOG, `${JSON.stringify({ argv, cwd: process.cwd() })}\n`);

const find = (dir) => {
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, name.name);
    if (name.isDirectory()) {
      const hit = find(path);
      if (hit) return hit;
    } else if (name.name.endsWith(`-${id}.jsonl`)) return path;
  }
};
const rollout = find(root);
if (mode === "foreign-writer") {
  process.stderr.write("Error: thread/resume: thread/resume failed: thread other already has an active writer (code -32600)\n");
  process.exit(1);
}
if (mode === "writer") {
  process.stderr.write("2026-12-13T13:00:00Z ERROR codex_core::session: Failed to create session\n");
  process.stderr.write(`Error: thread/resume: thread/resume failed: thread ${id} already has an active writer (code -32600)\n`);
  process.exit(1);
}
if (mode === "crash" || !rollout) {
  process.stderr.write(`Error: thread/resume failed: no rollout found for thread id ${id}\n`);
  process.exit(1);
}

let input = "";
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", async () => {
  if (mode === "silent") return setTimeout(() => {}, 8_000);
  const now = () => new Date().toISOString();
  const write = (record) => appendFileSync(rollout, `${JSON.stringify({ timestamp: now(), ...record })}\n`);
  const emit = (line) => process.stdout.write(`${JSON.stringify(line)}\n`);
  emit({ type: "thread.started", thread_id: id });
  write({ type: "event_msg", payload: { type: "task_started" } });
  write({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: input }] } });
  emit({ type: "turn.started" });
  await new Promise((r) => setTimeout(r, delay));
  if (mode === "approval-text") {
    emit({ type: "turn.failed", error: { message: "result_approval_required" } });
    process.exit(1);
  }
  if (mode === "approval-event") {
    emit({ type: "item.completed", item: {
      type: "mcp_tool_call", server: "keelbay", tool: "keelbay_work_submit", status: "failed",
      error: { message: "interactive approval is unavailable in exec mode" },
    } });
  }
  if (mode === "fail") {
    write({ type: "event_msg", payload: { type: "error", message: "model refused" } });
    emit({ type: "turn.failed", error: { message: "model refused" } });
    process.exit(1);
  }
  const ref = /· (msg_[\w-]+)\]/.exec(input)?.[1] ?? "none";
  const reply = await replyThroughKeelbay(ref);
  write({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: reply ?? `ACK ${ref}` }] } });
  write({ type: "event_msg", payload: { type: "task_complete" } });
  emit({ type: "turn.completed", usage: {} });
});

// `codex app-server`: newline JSON-RPC on stdio. `thread/name/set` appends to session_index.jsonl as Codex
// does; it answers only after `initialize`, and FAKE_CODEX_MODE=fail answers it with an error.
async function appServer() {
  let initialized = false;
  let buffered = "";
  const reply = (line) => process.stdout.write(`${JSON.stringify(line)}\n`);
  process.stdin.on("data", (chunk) => {
    buffered += chunk;
    let newline;
    while ((newline = buffered.indexOf("\n")) >= 0) {
      const request = JSON.parse(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
      if (request.method === "initialize") {
        initialized = true;
        reply({ id: request.id, result: { userAgent: "fake" } });
      } else if (request.method === "thread/queue/add" || request.method === "thread/queue/list") {
        const {threadId, clientUserMessageId, input} = request.params;
        const path = join(process.env.CODEX_HOME, "queue-" + threadId);
        let data = [];
        try { data = JSON.parse(readFileSync(path, "utf8")); } catch {}
        if (request.method === "thread/queue/list") {
          reply({id:request.id,result:{data:process.env.FAKE_QUEUE_HIDE ? [] : data, nextCursor:null}});
        } else {
          const item = {id:"q" + data.length, clientUserMessageId, input};
          writeFileSync(path, JSON.stringify([...data,item]));
          if (process.env.FAKE_QUEUE_DROP) process.exit(1);
          reply({id:request.id,result:{queuedSubmission:item}});
        }
      } else if (request.method === "thread/name/set") {
        if (!initialized || mode === "fail") reply({ id: request.id, error: { code: -32600, message: "thread not found" } });
        else {
          const entry = { id: request.params.threadId, thread_name: request.params.name, updated_at: new Date().toISOString() };
          appendFileSync(join(process.env.CODEX_HOME, "session_index.jsonl"), `${JSON.stringify(entry)}\n`);
          reply({ id: request.id, result: {} });
        }
      }
    }
  });
  await new Promise((resolve) => process.stdin.on("end", resolve));
  process.exit(0);
}

// FAKE_CODEX_REPLIES: {"<keelbay session id>": ["reply to turn 1", "reply to turn 2", …]} — answered the way
// the agent would through the mounted Keelbay MCP server (same daemon URL and session it was given).
async function replyThroughKeelbay(ref) {
  const script = JSON.parse(process.env.FAKE_CODEX_REPLIES ?? "{}");
  const mcpArgs = argv.find((a) => a.startsWith("mcp_servers.keelbay.args="));
  if (!mcpArgs) return undefined;
  const args = JSON.parse(mcpArgs.slice("mcp_servers.keelbay.args=".length));
  const daemon = args[args.indexOf("--daemon") + 1];
  const session = args[args.indexOf("--session") + 1];
  const replies = script[session];
  if (!replies) return undefined;
  const counter = join(process.env.CODEX_HOME, `turns-${session}`);
  let turn = 0;
  try {
    turn = Number(readFileSync(counter, "utf8"));
  } catch {}
  writeFileSync(counter, String(turn + 1));
  const text = replies[turn];
  if (!text) return undefined;
  const {createHash} = await import("node:crypto");
  const turnRunId = args[args.indexOf("--turn")+1];
  const credential = createHash("sha256").update(JSON.stringify([new URL(daemon).port, session, turnRunId])).digest("hex");
  const token=readFileSync(join(process.env.KEELBAY_HOME,"bindings",credential),"utf8");
  const res = await fetch(`${daemon}/api/agent/${session}/send`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-keelbay-turn": turnRunId, authorization:"Bearer "+token },
    body: JSON.stringify({ text, replyToMessageId: ref }),
  });
  if (!res.ok) process.stderr.write(`keelbay_send failed: ${await res.text()}\n`);
  return text;
}
