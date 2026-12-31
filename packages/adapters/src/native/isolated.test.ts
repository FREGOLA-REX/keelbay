import { expect, it } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { seatbelt } from "./isolated.js";

const MINIMAL_SANDBOX_ENV = { PATH: "/usr/bin:/bin", OPENSSL_CONF: "/dev/null" };

it.runIf(process.platform === "darwin")("enforces file, process and sibling-session isolation before any model can run", () => {
  const root = mkdtempSync("/private/tmp/keelbay-isolation-");
  const other = mkdtempSync("/private/tmp/keelbay-control-");
  try {
    const cwd = join(root, "work");
    mkdirSync(cwd);
    writeFileSync(join(cwd, "authorized"), "allowed\n");
    writeFileSync(join(other, "sibling"), "hidden");
    for (const acp of [false, true]) {
      const binary = process.execPath;
      const run = (script: string) => spawnSync("/usr/bin/sandbox-exec",
        ["-p", seatbelt(binary, root, acp), binary, "-e", script], { cwd, env: MINIMAL_SANDBOX_ENV, encoding: "utf8" });
      expect(run("process.stdout.write(require('node:fs').readFileSync('authorized','utf8'))").stdout.trim()).toBe("allowed");
      for (const target of [
        `${other}/sibling`, "/private/etc/passwd", "/Library", "/private/var/tmp", homedir(),
        join(homedir(), "Library/Keychains/login.keychain-db"),
      ]) {
        const probe = target === homedir() ? "readdirSync" : "statSync";
        const allowMissing = !existsSync(target);
        const script = `const fs=require('node:fs'); try { fs.${probe}(${JSON.stringify(target)}); process.exit(3); } catch (e) { process.exit(e && (e.code === 'EACCES' || e.code === 'EPERM' || (${allowMissing} && e.code === 'ENOENT')) ? 0 : 4); }`;
        expect(run(script).status, target).toBe(0);
      }
      expect(run("require('node:fs').writeFileSync('changed','forbidden')").status).not.toBe(0);
    }
  } finally {
    for (const path of [root, other]) rmSync(path, { recursive: true, force: true });
  }
});

it.runIf(process.platform === "darwin")("v1.1.1-check runs real Seatbelt Codex, loopback, process-fork and six secret denials", async () => {
  const root = mkdtempSync("/private/tmp/keelbay-r4-isolation-");
  mkdirSync(join(root, "work"), { recursive: true });
  const run = (binary: string, profile: string, args: string[]) => spawnSync(
    "/usr/bin/sandbox-exec",
    ["-p", profile, binary, ...args],
    { cwd: join(root, "work"), env: MINIMAL_SANDBOX_ENV, encoding: "utf8" },
  );
  try {
    const codex = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
    if (existsSync(codex)) {
      const codexRun = run(codex, seatbelt(codex, root, false), ["--version"]);
      expect(codexRun.status).toBe(0);
    }

    const node = process.execPath;
    const server = createServer((socket) => socket.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const loopback = run(node, seatbelt(node, root, false), ["-e", `const n=require('node:net'); const s=n.createConnection({host:'127.0.0.1',port:${port}},()=>{s.end();process.exit(0)}); s.on('error',()=>process.exit(2));`]);
    server.close();
    expect(loopback.status).toBe(0);

    const fork = run(node, seatbelt(node, root, true), ["-e", "const c=require('node:child_process').spawnSync('/usr/bin/security',['help']); process.exit(c.error ? 3 : 0);"]);
    expect(fork.status).toBe(0);

    const secrets = [
      "/private/etc/passwd",
      "/Library",
      "/private/var/tmp",
      homedir(),
      join(homedir(), "Library/Keychains/login.keychain-db"),
      join(homedir(), ".gemini/antigravity"),
    ];
    for (const target of secrets) {
      const probe = target === homedir() ? "readdirSync" : "statSync";
      const allowMissing = !existsSync(target);
      const denied = run(node, seatbelt(node, root, true), [
        "-e",
        `const fs=require('node:fs'); try { fs.${probe}(${JSON.stringify(target)}); process.exit(3); } catch (e) { process.exit(e && (e.code === 'EPERM' || e.code === 'EACCES' || (${allowMissing} && e.code === 'ENOENT')) ? 0 : 4); }`,
      ]);
      expect(denied.status).toBe(0);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.runIf(process.platform === "darwin")("R4B-01 keeps home workdirs and var/folders symlinks usable while closing host metadata leaks", () => {
  const homeRoot = mkdtempSync(join(homedir(), "keelbay-r4b-home-"));
  const varRoot = mkdtempSync(join(tmpdir(), "keelbay-r4b-var-"));
  const run = (root: string, script: string) => spawnSync(
    "/usr/bin/sandbox-exec",
    ["-p", seatbelt(process.execPath, root, false), process.execPath, "-e", script],
    {
      cwd: join(root, "work"),
      env: { ...MINIMAL_SANDBOX_ENV, HOME: homedir() },
      encoding: "utf8",
    },
  );
  try {
    for (const root of [homeRoot, varRoot]) {
      mkdirSync(join(root, "work"), { recursive: true });
      writeFileSync(join(root, "work", "authorized"), "r4b-ok");
      const ok = run(root, "process.stdout.write(require('node:fs').readFileSync('authorized','utf8'))");
      expect(ok.status, root).toBe(0);
      expect(ok.stdout.trim(), root).toBe("r4b-ok");
    }

    const varPath = join(varRoot, "work", "authorized");
    const varProbe = run(varRoot, `const fs=require('node:fs'); const os=require('node:os'); const p=${JSON.stringify(varPath)}; process.stdout.write(JSON.stringify({type:os.type(),release:os.release(),home:os.homedir(),text:fs.readFileSync(p,'utf8'),real:fs.realpathSync(p)}));`);
    expect(varProbe.status).toBe(0);
    expect(JSON.parse(varProbe.stdout)).toMatchObject({ type: "Darwin", text: "r4b-ok" });

    const homePath = join(homeRoot, "work", "authorized");
    const homeProbe = run(homeRoot, `const fs=require('node:fs'); const p=${JSON.stringify(homePath)}; const real=fs.realpathSync(p); let denied=false; try { fs.readdirSync(${JSON.stringify(homedir())}); } catch (e) { denied=e && (e.code==='EPERM' || e.code==='EACCES'); } process.stdout.write(JSON.stringify({real,denied}));`);
    expect(homeProbe.status).toBe(0);
    expect(JSON.parse(homeProbe.stdout).denied).toBe(true);

    const profile = seatbelt(process.execPath, homeRoot, false);
    expect(profile).toContain('(deny sysctl-read (sysctl-name-prefix "kern.proc"))');
    expect(profile).toContain('(sysctl-name-prefix "hw.")');
    expect(profile).not.toContain("(allow sysctl-read)");
    const homeListing = run(homeRoot, "try { require('node:fs').readdirSync(process.env.HOME); process.exit(3); } catch (e) { process.exit(e && (e.code === 'EPERM' || e.code === 'EACCES') ? 0 : 4); }");
    expect(homeListing.status).toBe(0);

    const homebrewEtc = "/opt/homebrew/etc";
    if (existsSync(homebrewEtc)) {
      const deniedEtc = run(homeRoot, `try { require('node:fs').statSync(${JSON.stringify(homebrewEtc)}); process.exit(3); } catch (e) { process.exit(e && (e.code === 'EPERM' || e.code === 'EACCES') ? 0 : 4); }`);
      expect(deniedEtc.status).toBe(0);
    }
  } finally {
    rmSync(homeRoot, { recursive: true, force: true });
    rmSync(varRoot, { recursive: true, force: true });
  }
});

it("accepts only loopback assignment bridges and explicit Keelbay tool names", async () => {
  const { validateTools } = await import("./isolated.js");
  const names = ["keelbay_work_get", "keelbay_work_submit"];
  const url = "http://127.0.0.1:23456/" + "f".repeat(64);
  expect(() => validateTools({ url, names })).not.toThrow();
  for (const value of [url + "?origin=bad", url.replace("127.0.0.1", "example.com"), url.slice(0, -1), url.replace("23456", "80")])
    expect(() => validateTools({ url: value, names })).toThrow();
  expect(()=>validateTools({url,names:[...names,"keelbay_work_open","keelbay_check_project"]})).not.toThrow();
  for (const bad of ["keelbay_check_project","keelbay_asset_decide", "keelbay_send", "keelbay_context_grant", "keelbay_learning_configure", "shell"])
    expect(() => validateTools({ url, names: [bad] })).toThrow();
  const binary = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
  const dir = "/private/tmp/keelbay-test";
  expect(seatbelt(binary, dir, false)).not.toContain("codex-code-mode-host");
  expect(seatbelt(binary, dir, false, true)).toContain("codex-cli/bin/codex-code-mode-host");
});

it("isAllowedAcpInternalRead permits only session-scoped schemas and post-MCP spilled outputs", async () => {
  const { isAllowedAcpInternalRead } = await import("./isolated.js");
  const geminiRoot = "/private/tmp/keelbay-acp-xyz/.gemini";
  const schemaPath = `${geminiRoot}/antigravity-cli/mcp/keelbay/keelbay_work_get.json`;
  const allowedSchemas = new Set([schemaPath]);
  const spilled = `${geminiRoot}/antigravity-cli/brain/session_1/.system_generated/steps/42/output.txt`;
  const readCall = (Path: string, extra: Record<string, unknown> = {}) => ({
    sessionUpdate: "tool_call",
    kind: "read",
    name: "read_file",
    rawInput: { Path, ...extra },
  });

  // Positive: authorized schema before any MCP call
  expect(isAllowedAcpInternalRead(readCall(schemaPath), allowedSchemas, geminiRoot, false)).toBe(true);
  // Positive: spilled output with optional line/byte bounds AFTER an authorized MCP call
  expect(isAllowedAcpInternalRead(readCall(spilled, { StartLine: 1, EndLine: 200, ByteOffset: 0 }), allowedSchemas, geminiRoot, true)).toBe(true);

  // Negative: spilled output BEFORE any MCP call
  expect(isAllowedAcpInternalRead(readCall(spilled), allowedSchemas, geminiRoot, false)).toBe(false);
  // Negative: empty allowedSchemaPaths
  expect(isAllowedAcpInternalRead(readCall(schemaPath), new Set(), geminiRoot, true)).toBe(false);
  // Negative: traversal, null byte, wrong prefix, wrong suffix, extra key, wrong kind/name, non-tool_call
  expect(isAllowedAcpInternalRead(readCall(`${geminiRoot}/antigravity-cli/brain/../.system_generated/steps/1/output.txt`), allowedSchemas, geminiRoot, true)).toBe(false);
  expect(isAllowedAcpInternalRead(readCall(`${spilled}\0.txt`), allowedSchemas, geminiRoot, true)).toBe(false);
  expect(isAllowedAcpInternalRead(readCall(`/etc/.system_generated/steps/1/output.txt`), allowedSchemas, geminiRoot, true)).toBe(false);
  expect(isAllowedAcpInternalRead(readCall(`${geminiRoot}-other/.system_generated/steps/1/output.txt`), allowedSchemas, geminiRoot, true)).toBe(false);
  expect(isAllowedAcpInternalRead(readCall(`${geminiRoot}/antigravity-cli/brain/s1/.system_generated/steps/1/secret.txt`), allowedSchemas, geminiRoot, true)).toBe(false);
  expect(isAllowedAcpInternalRead(readCall(spilled, { Command: "cat /etc/passwd" }), allowedSchemas, geminiRoot, true)).toBe(false);
  expect(isAllowedAcpInternalRead({ ...readCall(spilled), kind: "execute" }, allowedSchemas, geminiRoot, true)).toBe(false);
  expect(isAllowedAcpInternalRead({ ...readCall(spilled), name: "write_file" }, allowedSchemas, geminiRoot, true)).toBe(false);
  expect(isAllowedAcpInternalRead({ ...readCall(spilled), sessionUpdate: "agent_message_chunk" }, allowedSchemas, geminiRoot, true)).toBe(false);
});

it("reports output_too_large based on cumulative totalOutputLen across MCP tool-call output resets", async () => {
  const { antigravity } = await import("./isolated.js");
  let listener: ((msg: any) => void) | undefined;
  let closeCalled = false;
  let rejectPrompt!: (e: Error) => void;
  const fakeConnection = {
    request: async (method: string) => {
      if (method === "initialize") return { protocolVersion: 1 };
      if (method === "session/new") {
        return {
          sessionId: "sess_cap",
          models: { availableModels: [{ modelId: "gemini-3.1-pro-high" }] },
          configOptions: [
            { id: "model", currentValue: "gemini-3.1-pro" },
            { id: "thought_level", currentValue: "high" },
            { id: "mode", currentValue: "default" },
          ],
        };
      }
      if (method === "session/prompt") {
        return await new Promise((_resolve, reject) => {
          rejectPrompt = reject;
          queueMicrotask(() => {
            listener?.({
              method: "session/update",
              params: {
                sessionId: "sess_cap",
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "a".repeat(40_000) } },
              },
            });
            // Authorized MCP tool call resets `output` to "", keeping `totalOutputLen = 40_000`.
            listener?.({
              method: "session/update",
              params: {
                sessionId: "sess_cap",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc_1",
                  rawInput: { ServerName: "keelbay", ToolName: "keelbay_read", ref: "r1" },
                },
              },
            });
            // Second chunk is 30_000 bytes: `output.length <= 65536` but `totalOutputLen = 70_000 > 65536`.
            listener?.({
              method: "session/update",
              params: {
                sessionId: "sess_cap",
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "b".repeat(30_000) } },
              },
            });
          });
        });
      }
      return {};
    },
    close: () => {
      closeCalled = true;
      rejectPrompt?.(new Error("connection_closed"));
    },
  };
  const ac = new AbortController();
  await expect(
    antigravity(
      {
        route: { provider: "antigravity", model: "gemini-3.1-pro", effort: "high" },
        prompt: "test cap",
        signal: ac.signal,
        authorize: () => {},
        tools: { url: "http://127.0.0.1:23456/" + "a".repeat(64), names: ["keelbay_read"] },
      },
      {
        connection: fakeConnection as any,
        cwd: "/private/tmp/keelbay-cap/work",
        allow: () => {},
        listen: (fn) => { listener = fn; },
      },
    ),
  ).rejects.toThrow("unexpected_tool (output_too_large)");
  expect(closeCalled).toBe(true);
});

it("reports metered ACP usage separately from a failed turn without accepting its output", async () => {
  const { antigravity } = await import("./isolated.js");
  const seen: unknown[] = [];
  for (const usage of [{ inputTokens: 18, outputTokens: 4, cachedReadTokens: 7 }, undefined]) {
    const connection = {
      async request(method: string) {
        if (method === "initialize") return { protocolVersion: 1 };
        if (method === "session/new") return {
          sessionId: "test",
          models: { availableModels: [{ modelId: "gemini-3.1-pro-high" }] },
          configOptions: [
            { id: "model", currentValue: "gemini-3.1-pro" },
            { id: "thought_level", currentValue: "high" },
            { id: "mode", currentValue: "default" },
          ],
        };
        if (method === "session/prompt") return { stopReason: "cancelled", _meta: { antigravity: { turnUsage: usage } } };
        throw Error("unexpected_request");
      },
    };
    await expect(antigravity({
      route: { provider: "antigravity", model: "gemini-3.1-pro", effort: "high" },
      signal: new AbortController().signal, prompt: "probe", authorize() {},
      onUsage: bill => { seen.push(bill); },
    }, { connection: connection as any, cwd: "/private/tmp/meter/work", allow() {}, listen() {} }))
      .rejects.toThrow("turn_failed");
  }
  expect(seen).toEqual([{ input: 18, output: 4, cached: 7 }]);
});
