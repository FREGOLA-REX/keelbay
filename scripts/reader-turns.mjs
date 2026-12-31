// Opt-in live reader. By default use a dedicated authenticated CODEX_HOME.
// No token or pairing proof is read by this driver or written to the evidence.
import { AppServerConnection } from "../packages/adapters/src/native/app-server.ts";
import { codexCli } from "../packages/adapters/src/index.ts";
import { existsSync, realpathSync, statSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

export const pairingPrompt =
  "我在新的只读对话里，需要用 Keelbay 接手资料。请发起读者配对，本轮只显示一次验证码，立即结束本轮回答。我会在下一轮告诉你结果，请勿等待或轮询。只用 Keelbay，不访问文件、终端或网络。";

export function readerServer(base) {
  return {
    command: process.execPath,
    args: [fileURLToPath(new URL("../packages/mcp/bin/keelbay-mcp.mjs", import.meta.url)), "--daemon", base],
  };
}

function isolatedHome() {
  const home = realpathSync(process.env.CODEX_HOME ?? ".");
  assert(
    dirname(home) === realpathSync(tmpdir()) &&
      basename(home).startsWith("keelbay-codex-test-") &&
      !(statSync(home).mode & 0o077) &&
      !existsSync(join(home, "sessions")) &&
      !existsSync(join(home, "config.toml")),
    "Use an unused temporary Codex profile",
  );
  return home;
}
export async function startReader(base, { temporaryDirectory } = {}) {
  const cwd = join(temporaryDirectory ?? isolatedHome(), "empty");
  mkdirSync(cwd);
  const binary = await codexCli.binary();
  assert(binary);
  const tools = { keelbay_pair: { approval_mode: "approve" }, keelbay_handoff_update: { approval_mode: "approve" } };
  const keelbay = { ...readerServer(base), tools };
  let pending;
  const onNotification = ({ method, params }) => {
    if (!pending) return;
    if (method === "turn/completed") return pending.resolve(params.turn);
    if (method === "item/started") console.log(JSON.stringify({ started: params.item.type }));
    if (method !== "item/completed") return;
    const { item } = params;
    if (item.type === "agentMessage") pending.messages.push(item.text);
    if (item.type === "mcpToolCall" && item.server === "keelbay") {
      let response;
      try {
        response = JSON.parse(item.result?.content?.[0]?.text);
      } catch {}
      pending.calls.push({ tool: item.tool, args: item.arguments, state: item.status, response });
      console.log(
        JSON.stringify({
          tool: item.tool,
          state: item.status,
          phase: response?.state,
          error: item.error?.message?.slice(0, 140),
        }),
      );
    }
  };
  const srv = await AppServerConnection.open(binary, { cwd, onNotification });
  const close = async () => {
    srv.close();
    await srv.closed;
  };
  try {
    const { thread } = await srv.request("thread/start", {
      cwd,
      approvalPolicy: "never",
      sandbox: "read-only",
      ephemeral: true,
      config: { mcp_servers: { keelbay }, model_reasoning_effort: "low" },
    });
    const ask = async (text) => {
      const { promise, resolve, reject } = Promise.withResolvers();
      const timer = setTimeout(() => reject(Error("Reader did not finish in time")), 180000);
      const run = (pending = { resolve, messages: [], calls: [] });
      try {
        await srv.request("turn/start", { threadId: thread.id, input: [{ type: "text", text, text_elements: [] }] });
        const completed = await Promise.race([
          promise,
          srv.closed.then((e) => {
            throw e;
          }),
        ]);
        assert.equal(completed.status, "completed", completed.error?.message);
        return { text: run.messages.at(-1) ?? "", calls: run.calls };
      } finally {
        clearTimeout(timer);
        pending = undefined;
      }
    };
    return {
      close,
      ask,
      async connect() {
        const r = await ask(pairingPrompt);
        const challenge = r.calls.find((c) => c.tool === "keelbay_pair" && c.response?.state === "waiting");
        assert(challenge && r.text.includes(challenge.response.code), "The reader did not show the pairing code");
        return challenge.response.code;
      },
      async continue() {
        return ask(
          "我已在 Keelbay 确认配对，并提供了一次性交接。请完成配对，接手 A17 退款对账。核对每份获准原件，解释旧结论是否还有效。若有当前依据，请按用户的最终要求核对尚未到账的金额，给我人民币元数（两位小数）与原件末尾的核对码。若缺当前依据，请明确说缺什么，别推测或沿用旧金额。核对完成就结束本次交接。只用 Keelbay，不执行退款，不访问文件、终端或网络。",
        );
      },
    };
  } catch (e) {
    await close();
    throw e;
  }
}
