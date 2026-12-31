// Test-only fresh native conversations. These calls consume account quota
// and may leave native history. Production code resumes existing sessions.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { antigravityCli, codexCli, codexDialect } from "../packages/adapters/src/index.ts";

// Controlled Keelbay-only reviews. A read-only shell can still read files
// outside the experiment. Keep the configured model route, but remove ambient
// tools and host memories for this invocation only. Never edit Codex settings.
export async function reviewRestrictions(configured) {
  const flags = [
    ...["shell_tool", "shell_snapshot", "memories", "apps", "plugins"].flatMap(name => ["--disable", name]),
    "-c", "agents.enabled=false", "-c", 'web_search="disabled"',
  ];
  if (!configured) return ["--ignore-user-config", ...flags];
  const servers = JSON.parse(execFileSync(await codexCli.binary(), ["mcp", "list", "--json", ...flags], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  }));
  for (const { name, enabled } of servers) {
    if (name === "keelbay" || !enabled) continue;
    assert(/^[a-zA-Z0-9_-]+$/.test(name), "Unsupported MCP server name in review environment");
    flags.push("-c", "mcp_servers." + name + ".enabled=false");
  }
  return flags;
}

// Test setup only. The actual dispatch still runs its own admission checks.
// A fresh host may have the transcript open briefly after seeding.
export async function requireNativeReady(runtime, id, attempts = 1) {
  const session = runtime.bus.sessions.get(id);
  const adapter = runtime.native.find(a => a.id === session.adapterId);
  assert(adapter, "Fixture has no native adapter for " + id);
  for (let n = 1; ; n++) {
    const result = await adapter.readiness(session);
    if (result.ready) return adapter;
    if (n >= attempts || result.reason !== "attached")
      throw Error(`Native preflight ${id}: ${result.reason} (${result.detail ?? "no detail"})`);
    await sleep(450);
  }
}

const log = (value) => console.log(JSON.stringify(value));
export async function withAcp(cwd, run, observe, permission) {
  const child = spawn(
    await antigravityCli.binary(),
    [
      "acp",
      "--stdio",
      "--disable-telemetry",
      "--sandbox",
      "--process-per-session",
      "--include-default-customizations=false",
    ],
    { cwd, stdio: ["pipe", "pipe", "ignore"], detached: true },
  );
  const finished = new Promise((resolve) => child.on("close", resolve));
  let id = 0;
  const rpc = new Map();
  const send = (data) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n");
  const call = (method, params) =>
    new Promise((resolve, reject) => {
      const rid = ++id;
      const timer = setTimeout(
        () => reject(Error("timeout " + method)),
        permission && method === "session/prompt" ? 210000 : 65000,
      );
      rpc.set(rid, (obj) => {
        clearTimeout(timer);
        if (obj.error) reject(Error(method + " " + obj.error.code));
        else resolve(obj.result);
      });
      send({ id: rid, method, params });
    });
  createInterface({ input: child.stdout }).on("line", (line) => {
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      return;
    }
    if (o.method === "session/update") observe?.(o.params);
    if (!o.method) rpc.get(o.id)?.(o);
    else if (o.id !== undefined && o.method === "session/request_permission" && permission)
      send({ id: o.id, result: { outcome: permission(o.params) } });
    else if (o.id !== undefined) send({ id: o.id, error: { code: -32601, message: "unsupported" } });
  });
  try {
    const init = await call("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "Keelbay", version: "1.0" },
    });
    return await run(call, init);
  } finally {
    child.stdin.end();
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {}
    }, 2000);
    await finished;
    clearTimeout(timer);
  }
}

export async function antigravitySeed(
  cwd,
  onReady,
  initial = "这是隔离核算测试。请不要调用任何工具，只回复准备就绪。",
) {
  return withAcp(cwd, async (call, init) => {
    const { sessionId } = await call("session/new", { cwd, mcpServers: [] });
    const prompt = (text) => call("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    const resp = await prompt(initial);
    log({ version: init.agentInfo?.version, loaded: resp.stopReason });
    // Reopen only the newly created session. No prompt, approval or MCP
    // server participates in this independent host-side read.
    const replay = async () => {
      const updates = [];
      await withAcp(
        cwd,
        async (request) => {
          const loaded = await request("session/load", { sessionId, cwd, mcpServers: [] });
          assert.equal(loaded.sessionId, sessionId);
        },
        (notification) => {
          if (notification.sessionId === sessionId) updates.push(notification.update);
        },
      );
      return updates;
    };
    if (onReady) await onReady(sessionId, prompt, replay);
    return sessionId;
  });
}

export async function codexSeed(home, alias, initial) {
  const workdir = join(home, alias);
  mkdirSync(workdir);
  const child = spawn(
    await codexCli.binary(),
    ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "--json", "-c", 'model_reasoning_effort="low"', "-"],
    { cwd: workdir, stdio: ["pipe", "pipe", "ignore"], timeout: 120000 },
  );
  const stopped = new Promise((r) => child.on("exit", r));
  let thread,
    done = false;
  createInterface({ input: child.stdout }).on("line", (line) => {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (event.type === "thread.started") thread = event.thread_id;
    if (event.type === "turn.completed") done = true;
    if (event.type === "turn.failed") log({ seedFailed: event.error?.message?.slice(0, 154) });
  });
  child.stdin.end(
    initial ??
      "这是独立的 Keelbay 工作流测试。稍后将收到一项本地核算请求。现在只回复准备好，不要调用工具，不要读写文件。",
  );
  assert.equal(await stopped, 0);
  assert(done && thread);
  const dialect = codexDialect();
  const record = await dialect.locate(thread);
  assert(record);
  const info = await dialect.describe(record);
  assert.equal(info.workdir, workdir);
  return {
    provider: "codex",
    adapterId: "codex-native",
    host: info.host,
    nativeIdentity: thread,
    displayName: alias,
    alias,
    workdir,
  };
}
