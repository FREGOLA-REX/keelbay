import { isDeepStrictEqual } from "node:util";
import { KEELBAY_VERSION } from "@keelbay/core";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { acpArguments } from "./acp.js";
import { AppServerConnection, type AppServerMessage } from "./app-server.js";
import { antigravityCli, codexCli } from "./clis.js";

export type NativeRoute = {
  provider: "codex" | "antigravity";
  model: string;
  effort: "medium" | "high";
};
export type ModelReceipt = NativeRoute & {
  session: string;
  /** ACP runs exactly one prompt per session and returns no native turn id. */
  turn?: string;
  text: string;
  usage?: { input: number; cached?: number; output: number };
};
// Only an in-process issuer can supply this transport. Never accept its
// address or the list of tools in a model request or a persisted job.
type ToolScope = { url: string; names: readonly string[] };
const permitted = new Set(["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit",
  "keelbay_read", "keelbay_memory_search", "keelbay_individual_assets", "keelbay_individual_review",
  "keelbay_check_project", "keelbay_search", "keelbay_room", "keelbay_plan_set", "keelbay_work_dispatch", "keelbay_work_review",
  "learning_probe", "learning_prompt"]);
export function validateTools(scope: ToolScope) {
  check(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/[a-f0-9]{64}$/.test(scope.url) &&
    scope.names.length && scope.names.every(name => permitted.has(name)) &&
    (!scope.names.includes("keelbay_check_project") ||
      ["keelbay_work_get","keelbay_work_open","keelbay_work_submit"].every(name=>scope.names.includes(name))) &&
    Number(new URL(scope.url).port) > 1023, "invalid_isolated_tools");
}

export type ModelInvocation = {
  tools?: ToolScope;
  observe?: (method: string, type?: string) => void;
  /** Native billing is independent of accepting a completed answer. */
  onUsage?: (bill: NonNullable<ModelReceipt["usage"]>) => void;
  route: NativeRoute;
  prompt: string;
  signal: AbortSignal;
  // The runtime performs the last synchronous authorization before disclosure.
  authorize: (account: string) => void;
};
export type IsolatedExecutor = (input: ModelInvocation) => Promise<ModelReceipt>;

function check(value: unknown, reason: string): asserts value {
  if (!value) throw new Error(reason);
}

const escapeSeatbeltLiteral = (value: string) => {
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error("unsafe_host_path");
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
};

const safeRealpath = (value: string) => {
  try {
    return realpathSync(value);
  } catch {
    return value;
  }
};

function isOverlyBroadSeatbeltRoot(value: string): boolean {
  const parts = value.split("/").filter(Boolean);
  if (parts.length <= 2) return true;
  // A user home or a direct child of it is never a runtime root. Only an exact
  // binary directory or a versioned application/runtime leaf may be exposed.
  if (parts[0] === "Users" && parts.length <= 3) return true;
  return parts[0] === "private" && parts.length <= 3;
}

function runtimeRoots(binary: string): string[] {
  const realBinary = safeRealpath(binary);
  const roots = new Set<string>(["/System", "/usr/lib", "/usr/share", "/private/var/db"]);
  const parentRoot = safeRealpath(join(realBinary, "..", ".."));
  if (!isOverlyBroadSeatbeltRoot(parentRoot)) roots.add(parentRoot);
  else {
    const binaryDir = safeRealpath(join(realBinary, ".."));
    if (!isOverlyBroadSeatbeltRoot(binaryDir)) roots.add(binaryDir);
  }
  if (realBinary.startsWith("/opt/homebrew/")) {
    for (const path of ["/opt/homebrew/opt", "/opt/homebrew/Cellar"])
      if (existsSync(path)) roots.add(path);
  } else if (realBinary.startsWith("/usr/local/Cellar/")) {
    for (const path of ["/usr/local/opt", "/usr/local/Cellar"])
      if (existsSync(path)) roots.add(path);
  }
  return [...roots].sort();
}

function seatbeltAncestors(paths: readonly string[]): string[] {
  const out = new Set<string>(["/", "/dev", "/private", "/private/var", "/usr"]);
  for (const path of paths) {
    let current = path;
    while (current && current !== "/") {
      const parent = dirname(current);
      out.add(parent);
      if (parent === current) break;
      current = parent;
    }
  }
  return [...out].sort();
}

/**
 * Resolve the exact literal path to Codex's bundled `codex-code-mode-host` MCP helper
 * across both macOS `.app` bundles and non-`.app` (Homebrew / npm / standalone) installs.
 * Never widens permissions to any parent directory or shell.
 */
export function resolveCodexBridgeHelper(binary: string): string | undefined {
  const realBinary = safeRealpath(binary);
  const dir = dirname(realBinary);
  const candidates = [
    join(dir, "../../../bin/codex-code-mode-host"),
    join(dir, "codex-code-mode-host"),
    join(dir, "../bin/codex-code-mode-host"),
    join(dir, "../libexec/codex-code-mode-host"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      try {
        return realpathSync(candidate);
      } catch {
        return candidate;
      }
    }
  }
  if (realBinary.endsWith("/CodexCLI.app/Contents/MacOS/codex")) {
    return join(dir, "../../../bin/codex-code-mode-host");
  }
  return undefined;
}

// Only the host process may authenticate. No shell, editor, IDE, MCP
// configuration, parent environment or prior workspace enters this session.
export function seatbelt(binary: string, root: string, acp: boolean, bridge = false) {
  // Codex mediates its MCP calls through this bundled helper. Allow exactly
  // that executable in tool-bearing sessions, never its directory or shell.
  const realRoot = safeRealpath(root);
  const helper = !acp && bridge ? resolveCodexBridgeHelper(binary) : undefined;
  const allowBridge = Boolean(helper);
  const realBinary = safeRealpath(binary);
  const roots = runtimeRoots(realBinary);
  const allowedSubpaths = [...new Set([...roots, realRoot])].sort();
  const workRoot = join(realRoot, "work");
  const metadataLiterals = seatbeltAncestors([
    ...allowedSubpaths, realBinary, ...(helper ? [helper] : []), "/dev/null", "/dev/urandom", "/dev/random", "/dev/dtracehelper",
    "/var", "/tmp", "/etc",
  ]).map(p => `(literal "${escapeSeatbeltLiteral(p)}")`).join(" ");
  const readSubpaths = allowedSubpaths.map(p => `(subpath "${escapeSeatbeltLiteral(p)}")`).join(" ");
  const denyHostPaths = ["/Users", "/Volumes", "/Library", "/Applications", "/private/var/tmp",
    "/private/var/folders", "/private/var/root"]
    .map(p => `(subpath "${p}")`).join(" ");
  const home = safeRealpath(homedir());
  const secretPaths = [
    "/private/etc/passwd",
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".keelbay"),
    join(home, ".kube"),
    join(home, ".docker"),
    join(home, "Library/Keychains"),
    join(home, ".gemini/antigravity"),
  ].map(p => `(subpath "${escapeSeatbeltLiteral(p)}")`).join(" ");
  const homeLiteral = `(literal "${escapeSeatbeltLiteral(home)}")`;
  const etcLiterals = ["/private/etc/resolv.conf", "/private/etc/hosts", "/private/etc/ssl/cert.pem", "/private/etc/localtime"]
    .map(p => `(literal "${p}")`).join(" ");
  const traversalLiterals = ["/var", "/tmp", "/etc"]
    .map(p => `(literal "${p}")`).join(" ");
  const sysctlRules = `(allow sysctl-read
  (sysctl-name-prefix "hw.") (sysctl-name-prefix "machdep.cpu.") (sysctl-name "vm.page_size")
  (sysctl-name-prefix "kern.os") (sysctl-name "kern.version") (sysctl-name "kern.hostname")
  (sysctl-name "kern.argmax") (sysctl-name "kern.maxfilesperproc")
  (sysctl-name "kern.clockrate")) (deny sysctl-read (sysctl-name-prefix "kern.proc"))`;
  return `(version 1)
(deny default)
(deny file-read-data file-read-metadata ${denyHostPaths})
${sysctlRules}
(allow mach-lookup)
(allow file-read-metadata ${readSubpaths} ${metadataLiterals} ${traversalLiterals})
(allow file-map-executable)(allow process-info* (target self))
(allow file-read* ${readSubpaths} (literal "/") (literal "${escapeSeatbeltLiteral(realBinary)}")
(literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (literal "/dev/dtracehelper") ${etcLiterals} ${traversalLiterals})
(allow file-read-data (literal "/usr/bin/sandbox-exec") ${etcLiterals} ${traversalLiterals})
(allow network*)
${acp || allowBridge ? "(allow process-fork)" : ""}
(deny file-write*)
(allow signal (target self))
(allow process-exec (literal "${escapeSeatbeltLiteral(realBinary)}")${acp ? ' (literal "/usr/bin/security")' : ""})
${allowBridge ? `(allow process-exec file-read-data (literal "${escapeSeatbeltLiteral(helper!)}"))` : ""}
${allowBridge ? `(allow file-read* (literal "${escapeSeatbeltLiteral(helper!)}"))` : ""}
(allow file-write* (literal "/dev/null"))
(allow file-read-data file-read-metadata file-write* (subpath "${escapeSeatbeltLiteral(realRoot)}"))
(deny file-write* (subpath "${escapeSeatbeltLiteral(workRoot)}"))
(deny file-read-data file-read-metadata ${secretPaths})
(deny file-read-data ${homeLiteral})`;
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const tokens = (input: unknown, output: unknown, cached?: unknown) => {
  const valid = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
  if (valid(input) && valid(output)) return { input, output, ...(valid(cached) ? { cached } : {}) };
};

type Channel = { allow: (session: string, calls: Map<string, unknown>) => void; connection: AppServerConnection; cwd: string; listen: (handler: (msg: AppServerMessage) => void) => void };

async function codex({ route, prompt, signal, authorize, tools }: ModelInvocation, { connection: rpc, cwd, listen }: Channel) {
  await rpc.request("initialize", {
    clientInfo: { name: "keelbay", version: KEELBAY_VERSION }, capabilities: { experimentalApi: true },
  });
  rpc.notify("initialized");
  // External token auth is ephemeral. Never copy the host credential store,
  // refresh token or configuration to a job directory.
  const home = process.env.KEELBAY_ISOLATED_CODEX_HOME;
  check(home, "isolated_account_required");
  let auth: any;
  try {
    auth = JSON.parse(await readFile(join(home, "auth.json"), "utf8"));
  } catch {
    throw Error("authentication_required");
  }
  const { access_token, account_id } = auth?.tokens ?? {};
  check(typeof access_token === "string" && typeof account_id === "string" && account_id, "authentication_required");
  await rpc.request("account/login/start", { type: "chatgptAuthTokens", accessToken: access_token, chatgptAccountId: account_id });
  const started = await rpc.request("thread/start", {
    cwd, model: route.model, ephemeral: true, approvalPolicy: "never", sandbox: "read-only",
    allowProviderModelFallback: false, environments: [], dynamicTools: [],
    config: {
      ...(tools && { mcp_servers: { keelbay: {
        url: tools.url, required: true, enabled_tools: tools.names,
        tools: Object.fromEntries(tools.names.map(n => [n, { approval_mode: "approve" }])),
      } } }),
      model_reasoning_effort: route.effort, web_search: "disabled",
      features: { shell_tool: false, apps: false, multi_agent: false, memories: false, plugins: false,
        code_mode: false, code_mode_only: false },
    },
  });
  const session = started.thread?.id;
  check(session && started.cwd === cwd && started.instructionSources?.length === 0 &&
    started.sandbox?.type === "readOnly" && started.sandbox.networkAccess === false &&
    started.approvalPolicy === "never", "host_isolation_unproven");
  check(started.model === route.model && started.reasoningEffort === route.effort, "model_echo_mismatch");
  let output = "";
  let turnId: string | undefined;
  let usage: ModelReceipt["usage"];
  let finish!: () => void, fail!: (reason: Error) => void;
  const completed = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
  listen(({ method, params: p }) => {
    if (p?.threadId !== session) return;
    if (method === "model/rerouted") return fail(Error("model_rerouted"));
    const id = p.turnId ?? p.turn?.id;
    if (id && turnId && id !== turnId) return fail(Error("turn_mismatch"));
    if (id) turnId = id;
    if (method === "item/started" || method === "item/completed") {
      if (p.item?.type === "mcpToolCall" && p.item.server === "keelbay" && tools?.names.includes(p.item.tool)) return;
      if (!["userMessage", "agentMessage", "reasoning"].includes(p.item?.type))
        return fail(Error("unexpected_tool"));
      if (method === "item/completed" && p.item.type === "agentMessage" && p.item.phase !== "commentary")
        output = p.item.text;
    }
    if (method === "thread/tokenUsage/updated") {
      const total = p.tokenUsage?.total;
      usage = tokens(total?.inputTokens, total?.outputTokens, total?.cachedInputTokens);
    }
    if (method === "turn/completed") {
      if (p.turn?.status === "completed") finish();
      else fail(Error("turn_failed"));
    }
  });
  signal.throwIfAborted();
  authorize(hash(account_id));
  const [reply] = await Promise.all([
    rpc.request("turn/start", { threadId: session, input: [{ type: "text", text: prompt }] }),
    Promise.race([completed, rpc.closed.then(() => { throw Error("host_disconnected"); })]),
  ]);
  check(reply.turn?.id === turnId && turnId && output && output.length <= 65536, "turn_mismatch");
  return { provider: "codex" as const, model: started.model, effort: started.reasoningEffort,
    session, turn: turnId, text: output, usage };
}

const ACP_READ_KEYS = new Set(["Path", "StartLine", "EndLine", "ByteOffset"]);

/**
 * Antigravity ACP writes two strictly internal artifacts inside this single-turn ephemeral
 * `<root>/.gemini` directory:
 * 1. Authorized MCP tool schemas (`antigravity-cli/mcp/keelbay/<tool>.json`) before tool calls.
 * 2. Spilled authorized MCP tool outputs (`.../.system_generated/steps/<id>/output.txt`) when a
 *    legitimate multi-author MCP response (e.g., `keelbay_work_get`) exceeds ACP's inline limit.
 * Allow read-only `read_file` strictly on those exact paths inside THIS ephemeral session root
 * (and only after an authorized Keelbay MCP call for spilled outputs) — zero traversal, zero host reads.
 */
export function isAllowedAcpInternalRead(
  u: any,
  allowedSchemaPaths: ReadonlySet<string>,
  geminiRoot: string,
  hasCalledMcpTool: boolean,
): boolean {
  if (!allowedSchemaPaths.size || u?.sessionUpdate !== "tool_call") return false;
  if (u.kind !== "read" || (u.name !== undefined && u.name !== "read_file")) return false;
  const raw = u.rawInput;
  if (!raw || typeof raw !== "object" || typeof raw.Path !== "string") return false;
  for (const k of Object.keys(raw)) if (!ACP_READ_KEYS.has(k)) return false;
  if (allowedSchemaPaths.has(raw.Path)) return true;
  if (!hasCalledMcpTool) return false;
  if (raw.Path.includes("..") || raw.Path.includes("\0")) return false;
  return (
    raw.Path.startsWith(geminiRoot + "/") &&
    /\/\.system_generated\/steps\/[A-Za-z0-9_-]+\/output\.txt$/.test(raw.Path)
  );
}

/**
 * Segment multi-turn Antigravity ACP replies across `tool_call` boundaries so
 * pre-tool commentary ("Let me check the file...") never gets concatenated onto
 * the post-tool final JSON reply. Falls back to the last non-empty segment if
 * no text follows the final tool call.
 */
export function segmentAcpReply(updates: ReadonlyArray<{ sessionUpdate?: string; content?: { type?: string; text?: string } }>): string {
  let current = "";
  let lastNonEmpty = "";
  for (const u of updates) {
    if (u?.sessionUpdate === "tool_call") {
      if (current.trim()) lastNonEmpty = current;
      current = "";
    } else if (u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text" && typeof u.content.text === "string") {
      current += u.content.text;
    }
  }
  return current.trim() ? current : lastNonEmpty;
}

export async function antigravity({ route, prompt, signal, authorize, tools, onUsage }: ModelInvocation, { connection: rpc, cwd, listen, allow }: Channel) {
  const geminiRoot = join(dirname(cwd), ".gemini");
  const mcpSchemaDir = join(geminiRoot, "antigravity-cli", "mcp", "keelbay");
  const allowedSchemaPaths = new Set((tools?.names ?? []).map((n) => join(mcpSchemaDir, `${n}.json`)));
  const hello = await rpc.request("initialize", {
    clientInfo: { name: "Keelbay", version: "1.0" }, protocolVersion: 1, clientCapabilities: {},
  });
  check(hello.protocolVersion === 1, "host_isolation_unproven");
  const mcpServers = tools ? [{ type: "http", name: "keelbay", url: tools.url, headers: [] }] : [];
  const created = await rpc.request("session/new", { cwd, mcpServers });
  const session = created.sessionId;
  const modelId = route.model + "-" + route.effort;
  check(session && created.models?.availableModels?.some((row: any) => row.modelId === modelId), "model_unavailable");
  type Option = { id: string; currentValue: string };
  const option = (options: Option[], name: string) => options?.find(o => o.id === name)?.currentValue;
  let options: Option[] = created.configOptions;
  for (const [configId, value] of [["model", route.model], ["thought_level", route.effort]] as const) {
    if (option(options, configId) === value) continue;
    const result = await rpc.request("session/set_config_option", { sessionId: session, configId, value });
    options = result.configOptions;
  }
  const model = option(options, "model"), effort = option(options, "thought_level");
  check(model === route.model && effort === route.effort && option(options, "mode") === "default", "model_echo_mismatch");
  let output = "";
  let lastNonEmptyOutput = "";
  let totalOutputLen = 0;
  let unsafe = false;
  let unsafeReason = "";
  let hasCalledMcpTool = false;
  const calls = new Map<string, unknown>();
  if (tools) allow(session, calls);
  listen(({ method, params }) => {
    if (method !== "session/update" || params?.sessionId !== session) return;
    const u = params.update;
    if (u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") {
      output += u.content.text;
      totalOutputLen += u.content.text.length;
    }
    const changed = u?.sessionUpdate === "config_option_update" &&
      (option(u.configOptions, "model") !== model || option(u.configOptions, "thought_level") !== effort ||
        option(u.configOptions, "mode") !== "default");
    if (u?.sessionUpdate === "tool_call" && typeof u.toolCallId === "string" &&
      u.rawInput?.ServerName === "keelbay" && tools?.names.includes(u.rawInput.ToolName)) {
      if (output.trim()) lastNonEmptyOutput = output;
      output = "";
      calls.set(u.toolCallId, u.rawInput);
      hasCalledMcpTool = true;
      return;
    }
    if (isAllowedAcpInternalRead(u, allowedSchemaPaths, geminiRoot, hasCalledMcpTool)) {
      if (output.trim()) lastNonEmptyOutput = output;
      output = "";
      return;
    }
    if (changed || u?.sessionUpdate === "tool_call" || totalOutputLen > 65536) {
      unsafe = true;
      const rawObj = u?.rawInput && typeof u.rawInput === "object" ? u.rawInput : undefined;
      const rawKeys = rawObj ? Object.keys(rawObj).sort().join(",") : "";
      const p = typeof rawObj?.Path === "string" ? rawObj.Path : "";
      const pScope = !p
        ? ""
        : p.startsWith(geminiRoot + "/")
          ? "gemini:" + p.slice(geminiRoot.length + 1).replace(/[0-9a-f-]{12,}/gi, "<id>").slice(-60)
          : p.startsWith(cwd + "/")
            ? "cwd"
            : "ext";
      unsafeReason = changed
        ? "config_changed"
        : totalOutputLen > 65536
          ? "output_too_large"
          : `${String(u?.kind ?? "?")}:${String(u?.name ?? "?")}:${String(rawObj?.ServerName ?? "")}:${String(rawObj?.ToolName ?? "")}:${rawKeys}${pScope ? ":" + pScope : ""}`;
      rpc.close();
    }
  });
  signal.throwIfAborted();
  authorize("antigravity-local");
  // The caller owns the deadline and kills the process group through signal.
  // A shorter transport deadline would lose a late usage receipt, especially
  // for high-effort diagnostic turns without tools.
  const result = await rpc.request("session/prompt", { sessionId: session, prompt: [{ type: "text", text: prompt }] },
    600_000).catch(error => {
      if (unsafe) throw Error(`unexpected_tool (${unsafeReason})`);
      throw error;
    });
  const finalOutput = output.trim() ? output : lastNonEmptyOutput;
  const meter = result.usage ?? result._meta?.antigravity?.turnUsage;
  const usage = tokens(meter?.inputTokens, meter?.outputTokens, meter?.cachedReadTokens);
  if (usage) onUsage?.({ ...usage });
  check(!unsafe && result.stopReason === "end_turn" && finalOutput, "turn_failed");
  return { provider: "antigravity" as const, model, effort, session, text: finalOutput, usage };
}

/** Resolve native capabilities from the execution route, never the simulated member. */
export function isolatedCli(route: NativeRoute) {
  if (route.provider === "antigravity") return antigravityCli;
  if (route.provider === "codex") return codexCli;
  throw Error("unsupported_isolated_provider");
}

export const runIsolated: IsolatedExecutor = async input => {
  const { signal, route, tools } = input;
  if (tools) validateTools(tools);
  signal.throwIfAborted();
  check(process.platform === "darwin", "host_isolation_unavailable");
  const cli = isolatedCli(route);
  const acp = cli === antigravityCli;
  const path = await cli.binary();
  check(path, "host_unavailable");
  const binary = await realpath(path);
  const root = await realpath(await mkdtemp("/private/tmp/keelbay-session-"));
  const cwd = join(root, "work");
  const tmp = join(root, "tmp");
  const home = join(root, ".codex");
  try {
    for (const dir of [cwd, tmp, home]) await mkdir(dir, { mode: 0o700 });
    const args = acp ? [...acpArguments, "--gemini-dir", join(root, ".gemini")] : ["app-server", "--stdio"];
    signal.throwIfAborted();
    const child = spawn("/usr/bin/sandbox-exec", ["-p", seatbelt(binary, root, acp, !!tools), binary, ...args], {
      cwd, detached: true, stdio: ["pipe", "pipe", "pipe"],
      // Only the system credential helper can use the login keychain.
      // ACP resolves its account via HOME and its session files via --gemini-dir.
      env: { PWD: cwd, HOME: acp ? homedir() : root, TMPDIR: tmp + "/", PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", OPENSSL_CONF: "/dev/null",
        CODEX_HOME: home, XDG_CACHE_HOME: join(root, "cache") },
    });
    let handler: ((msg: AppServerMessage) => void) | undefined;
    let denied = false;
    let enabled: { session: string; calls: Map<string, unknown> } | undefined;
    const allow = (session: string, calls: Map<string, unknown>) => { enabled = { session, calls }; };
    const connection = new AppServerConnection(child, {
      notification: msg => {
        input.observe?.(msg.method, msg.params?.item?.type ?? msg.params?.update?.sessionUpdate);
        const update = msg.params?.update;
        if (update?.sessionUpdate === "tool_call") {
          const raw = update.rawInput;
          const path = typeof raw?.Path === "string"
            ? raw.Path.startsWith(root + "/") ? "session" : "outside" : "";
          input.observe?.("tool/request", [update.kind, Object.keys(raw ?? {}), raw?.ServerName, raw?.ToolName, path].join("/"));
        }
        handler?.(msg);
      },
      request: async ({ method, params }) => {
        if (acp && enabled && tools && method === "session/request_permission" && params?.sessionId === enabled.session) {
          const tool = params.toolCall;
          const expected = enabled.calls.get(tool?.toolCallId);
          enabled.calls.delete(tool?.toolCallId);
          const option = Array.isArray(params.options) && params.options.find((o: any) => o.kind === "allow_once");
          if (!signal.aborted && expected && isDeepStrictEqual(expected, tool.rawInput) &&
              typeof option?.optionId === "string" && tools.names.includes(tool.rawInput.ToolName))
            return { outcome: { outcome: "selected", optionId: option.optionId } };
        }
        denied = true;
        throw Error("tool_denied");
      },
    }, acp);
    const kill = () => {
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* group already exited */ }
      }
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill("SIGKILL"); } catch { /* process already exited */ }
      }
    };
    signal.addEventListener("abort", kill, { once: true });
    try {
      const receipt = await (acp ? antigravity : codex)(input, { connection, cwd, allow, listen: fn => { handler = fn; } });
      signal.throwIfAborted();
      check(!denied, "unexpected_tool");
      return receipt;
    } finally {
      signal.removeEventListener("abort", kill);
      kill();
      connection.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 2 });
  }
};
