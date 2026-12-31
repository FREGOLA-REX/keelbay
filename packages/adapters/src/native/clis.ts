import { constants } from "node:fs";
import { access, appendFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { readAntigravityUsage, readCodexUsage } from "./usage.js";
import { codexQueue } from "./codex-queue.js";
import { appServerCall } from "./app-server.js";
import type { TurnCli } from "./native-turn-adapter.js";
import {
  normalizeToolStatus,
  sanitizeToolName,
  type TurnProgressDelta,
} from "./turn-progress.js";

const toml = (value: string) => JSON.stringify(value);

/** `codex exec … resume <id> -`: one turn on an existing thread, prompt on stdin, JSONL on stdout. */
export const codexCli = {
  usage: readCodexUsage,
  queue: codexQueue,
  binary: () => resolveBinary("codex", process.env.KEELBAY_CODEX_BIN, codexBundles),
  args: ({ nativeSessionId, mcp, policy, approvedTools = [] }) => [
    "exec",
    "--json",
    "--skip-git-repo-check",
    ...(policy.sandbox ? ["-c", `sandbox_mode=${toml(policy.sandbox)}`] : []),
    ...(policy.networkAccess ? ["-c", "sandbox_workspace_write.network_access=true"] : []),
    "-c",
    `mcp_servers.keelbay.command=${toml(mcp.command)}`,
    "-c",
    `mcp_servers.keelbay.args=[${mcp.args.map(toml).join(",")}]`,
    ...approvedTools.flatMap(tool => {
      if (!/^keelbay_[a-z_]+$/.test(tool)) throw Error("invalid_tool_identifier");
      return ["-c", `mcp_servers.keelbay.tools.${tool}.approval_mode="approve"`];
    }),
    "resume",
    nativeSessionId,
    "-",
  ],
  signal: (line) => {
    if (line.type === "item.completed" && line.item?.type === "mcp_tool_call" &&
        line.item.server === "keelbay" && line.item.status === "failed" &&
        /interactive approval is unavailable/.test(line.item.error?.message ?? "")) {
      if (line.item.tool === "keelbay_work_submit")
        return { failed: "result_approval_required", approvalBlocked: "submission" };
      return {
        failed: "tool_approval_required",
        approvalBlocked: line.item.tool === "keelbay_plan_set" ? "plan" :
          line.item.tool === "keelbay_work_accept" ? "acceptance" : "tool",
      };
    }
    if (line.type === "turn.started") return { started: true };
    if (line.type === "turn.completed") return { done: true };
    if (line.type === "turn.failed") return { failed: String(line.error?.message ?? "turn failed") };
    // top-level `error` records are fatal; item-level errors are warnings the CLI prints and continues
    if (line.type === "error") return { failed: String(line.message ?? "error") };
    return undefined;
  },
  progress: (line): TurnProgressDelta | TurnProgressDelta[] | undefined => {
    // Public whitelist only: strictly skip reasoning / thought items and raw command/argument payloads.
    if (line.type === "item.agent_message.delta" || line.type === "agent_message.delta") {
      const delta = typeof line.delta === "string" ? line.delta : "";
      if (!delta) return undefined;
      return {
        kind: "text_delta",
        text: delta,
        itemId: typeof line.item_id === "string" ? line.item_id : typeof line.item?.id === "string" ? line.item.id : undefined,
      };
    }
    if (line.type !== "item.started" && line.type !== "item.updated" && line.type !== "item.completed") return undefined;
    const item = line.item;
    if (!item || typeof item !== "object") return undefined;
    if (item.type === "reasoning" || item.type === "thought") return undefined;
    const itemId = typeof item.id === "string" ? item.id : undefined;
    if (item.type === "agent_message") {
      if (typeof item.delta === "string" && item.delta) {
        return { kind: "text_delta", text: item.delta, itemId };
      }
      if (line.type === "item.completed") {
        const text =
          typeof item.text === "string"
            ? item.text
            : Array.isArray(item.content)
              ? item.content
                  .filter((c: any) => (c?.type === "output_text" || c?.type === "text") && typeof c.text === "string")
                  .map((c: any) => c.text)
                  .join("")
              : "";
        if (text) return { kind: "text_delta", text, itemId, isFinalItemText: true };
      }
      return undefined;
    }
    const status =
      line.type === "item.started"
        ? "running"
        : line.type === "item.completed"
          ? normalizeToolStatus(item.status ?? (typeof item.exit_code === "number" && item.exit_code !== 0 ? "failed" : "completed"))
          : normalizeToolStatus(item.status ?? "running");
    if (item.type === "mcp_tool_call") {
      const label = item.server && item.tool ? `${item.server}.${item.tool}` : item.tool ?? item.server;
      const name = sanitizeToolName(label);
      return {
        kind: "tool",
        tool: { id: itemId ?? name ?? "mcp_tool", ...(name ? { name } : {}), status },
      };
    }
    if (item.type === "command_execution") {
      // Never leak raw command arguments, environment variables, or shell output.
      return {
        kind: "tool",
        tool: { id: itemId ?? "shell", name: "shell", status },
      };
    }
    if (item.type === "file_change") {
      return {
        kind: "tool",
        tool: { id: itemId ?? "file_change", name: "file_change", status },
      };
    }
    if (item.type === "web_search") {
      return {
        kind: "tool",
        tool: { id: itemId ?? "web_search", name: "web_search", status },
      };
    }
    return undefined;
  },
  // The app server is how Codex's own apps rename a thread: it updates the session index and the
  // thread database they list from.
  rename: ({ binary, nativeSessionId, title }) =>
    appServerCall(binary, "thread/name/set", { threadId: nativeSessionId, name: title }).then(() => undefined),
} satisfies TurnCli;

/** Resume verified CLI records through an isolated ACP process only. */
export const antigravityCli = {
  binary: () => resolveBinary("agy", process.env.KEELBAY_AGY_BIN, agyBundles),
  protocol: "acp",
  textEntries: true,
  usage: readAntigravityUsage,
} satisfies TurnCli;

/** Turn credentials are passed by per-invocation MCP configuration only. */
/** `claude -p --resume <id>`: one turn on an existing session, prompt on stdin, stream-json on stdout. */
export const claudeCli = {
  binary: () => resolveBinary("claude", process.env.KEELBAY_CLAUDE_BIN, claudeBundles),
  args: ({ nativeSessionId, mcp, policy }) => [
    "-p",
    "--resume",
    nativeSessionId,
    ...(policy.permissionMode ? ["--permission-mode", policy.permissionMode] : []),
    "--output-format",
    "stream-json",
    "--verbose",
    "--mcp-config",
    JSON.stringify({ mcpServers: { keelbay: { command: mcp.command, args: mcp.args } } }),
    "--allowedTools",
    "mcp__keelbay",
  ],
  signal: (line) => {
    if (line.type === "system" && line.subtype === "init") return { started: true };
    if (line.type === "result")
      return line.is_error ? { failed: String(line.result ?? line.subtype ?? "turn failed") } : { done: true };
    return undefined;
  },
  progress: (line): TurnProgressDelta | TurnProgressDelta[] | undefined => {
    // Public whitelist only: strictly skip thinking / redacted_thinking blocks and raw tool inputs.
    const streamEvent = line.type === "stream_event" && line.event && typeof line.event === "object" ? line.event : line;
    if (streamEvent.type === "content_block_delta") {
      if (streamEvent.delta?.type === "text_delta" && typeof streamEvent.delta.text === "string" && streamEvent.delta.text) {
        return {
          kind: "text_delta",
          text: streamEvent.delta.text,
          itemId: typeof streamEvent.message_id === "string" ? streamEvent.message_id : typeof line.uuid === "string" ? line.uuid : undefined,
        };
      }
      // thinking_delta / signature_delta / input_json_delta are strictly ignored.
      return undefined;
    }
    if (streamEvent.type === "content_block_start" && streamEvent.content_block?.type === "tool_use") {
      const block = streamEvent.content_block;
      const name = sanitizeToolName(block.name);
      return {
        kind: "tool",
        tool: {
          id: typeof block.id === "string" ? block.id : `tool_${streamEvent.index ?? 0}`,
          ...(name ? { name } : {}),
          status: "running",
        },
      };
    }
    if (line.type === "assistant" && Array.isArray(line.message?.content)) {
      const messageKey = typeof line.message?.id === "string" ? line.message.id : typeof line.uuid === "string" ? line.uuid : undefined;
      const out: TurnProgressDelta[] = [];
      for (const block of line.message.content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "thinking" || block.type === "redacted_thinking") continue;
        if (block.type === "text" && typeof block.text === "string" && block.text) {
          out.push({ kind: "text_delta", text: block.text, itemId: messageKey, isFinalItemText: true });
        } else if (block.type === "tool_use") {
          const name = sanitizeToolName(block.name);
          out.push({
            kind: "tool",
            tool: {
              id: typeof block.id === "string" ? block.id : (name ?? "tool"),
              ...(name ? { name } : {}),
              status: "running",
            },
          });
        }
      }
      return out.length ? out : undefined;
    }
    return undefined;
  },
  // `/rename` appends exactly this record; Claude's session list and resume picker read the newest one.
  rename: ({ nativeSessionId, transcript, title }) =>
    appendFile(
      transcript,
      `${JSON.stringify({ type: "custom-title", customTitle: title, sessionId: nativeSessionId })}\n`,
    ),
} satisfies TurnCli;

/** Explicit override, then PATH, then where vendor apps bundle the CLI. */
async function resolveBinary(name: string, override: string | undefined, bundles: () => Promise<string[]>) {
  const candidates = [
    ...(override ? [override] : []),
    ...(process.env.PATH ?? "")
      .split(delimiter)
      .filter(Boolean)
      .map((dir) => join(dir, name)),
    ...(await bundles()),
  ];
  for (const candidate of candidates) {
    if (
      await access(candidate, constants.X_OK).then(
        () => true,
        () => false,
      )
    )
      return candidate;
  }
  return undefined;
}

/** Codex ships inside the ChatGPT editor extension (VS Code / Cursor) and the ChatGPT desktop app. */
async function codexBundles(): Promise<string[]> {
  const platform = `${process.platform === "darwin" ? "macos" : process.platform}-${process.arch === "arm64" ? "aarch64" : "x86_64"}`;
  const out: string[] = [];
  for (const editor of [".vscode", ".cursor", ".vscode-insiders"]) {
    const root = join(homedir(), editor, "extensions");
    const names = await readdir(root).catch(() => [] as string[]);
    for (const name of names
      .filter((n) => n.startsWith("openai.chatgpt-"))
      .sort()
      .reverse())
      out.push(join(root, name, "bin", platform, "codex"));
  }
  out.push("/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex");
  return out;
}

async function claudeBundles(): Promise<string[]> {
  return [join(homedir(), ".claude", "local", "claude")];
}

async function agyBundles(): Promise<string[]> {
  return [
    join(homedir(), ".gemini", "bin", "agy"),
    join(homedir(), ".antigravity", "antigravity", "bin", "agy"),
    "/Applications/Antigravity.app/Contents/Resources/bin/agy",
  ];
}
