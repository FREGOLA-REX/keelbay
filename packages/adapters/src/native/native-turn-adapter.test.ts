import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Message, Session } from "@keelbay/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeCli, codexCli } from "./clis.js";
import { openTranscripts } from "./open-transcripts.js";
import { NativeTurnAdapter, type TurnEnd } from "./native-turn-adapter.js";
import { claudeDialect, codexDialect, readPolicy, readTranscript, turnState } from "./transcripts.js";

const FAKE = fileURLToPath(new URL("./fixtures/fake-codex.mjs", import.meta.url));
const posix = process.platform !== "win32";

let home: string;
let workdir: string;
let argsLog: string;
let ends: TurnEnd[];

const index = () => join(home, "session_index.jsonl");

function rollout(id: string, records: Array<Record<string, unknown>>, cwd = workdir) {
  const day = join(home, "sessions", "2026", "11", "18");
  mkdirSync(day, { recursive: true });
  const path = join(day, `rollout-2026-11-18T10-00-00-${id}.jsonl`);
  const lines = [{ type: "session_meta", payload: { id, cwd, originator: "codex_exec" } }, ...records];
  writeFileSync(path, lines.map((r) => JSON.stringify({ timestamp: "2026-11-18T10:00:00Z", ...r })).join("\n") + "\n");
  // not "written moments ago": these fixtures stand for existing, idle sessions
  const old = new Date(Date.now() - 600_000);
  utimesSync(path, old, old);
  return path;
}

const said = (role: "user" | "assistant", text: string) => ({
  type: "response_item",
  payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] },
});
const event = (type: string) => ({ type: "event_msg", payload: { type } });

/** Last written `ms` ago (negative: right now). */
function age(path: string, ms: number) {
  const at = new Date(Date.now() - Math.max(ms, 0));
  utimesSync(path, at, at);
}

function adapter(overrides: { binary?: string | null; startTimeoutMs?: number; staleTurnMs?: number; dialect?: ReturnType<typeof codexDialect> } = {}) {
  return new NativeTurnAdapter({
    id: "codex-native",
    dialect: overrides.dialect ?? codexDialect(join(home, "sessions")),
    cli: { ...codexCli, binary: async () => (overrides.binary === null ? undefined : (overrides.binary ?? FAKE)) },
    mcp: { command: "node", args: ["/opt/keelbay-mcp.mjs", "--daemon", "http://127.0.0.1:1"] },
    onTurnEnd: (end) => ends.push(end),
    startTimeoutMs: overrides.startTimeoutMs ?? 5000,
    staleTurnMs: overrides.staleTurnMs,
  });
}

const session = (nativeIdentity: string, extra: Partial<Session> = {}): Session => ({
  id: `s_${nativeIdentity}`,
  workspaceId: "default",
  provider: "codex",
  harness: "cli",
  host: "headless",
  nativeIdentity,
  displayName: nativeIdentity,
  alias: nativeIdentity,
  communicationEnabled: true,
  adapterId: "codex-native",
  workdir,
  ...extra,
});

const message = (id: string) => ({ id }) as Message;
const query = (id: string, body: string) => `[来自 lead]\n\n[原始消息 · v1 · ${id}]\n${body}`;

async function until<T>(read: () => T | undefined, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "keelbay-native-"));
  workdir = mkdtempSync(join(tmpdir(), "keelbay-work-"));
  argsLog = join(home, "argv.jsonl");
  ends = [];
  process.env.CODEX_HOME = home;
  process.env.FAKE_CODEX_ARGS_LOG = argsLog;
  delete process.env.FAKE_CODEX_MODE;
  delete process.env.FAKE_CODEX_TURN_MS;
});

afterEach(() => {
  delete process.env.FAKE_CODEX_MODE;
  delete process.env.FAKE_CODEX_TURN_MS;
  rmSync(home, { recursive: true, force: true });
  rmSync(workdir, { recursive: true, force: true });
});

describe.skipIf(!posix)("NativeTurnAdapter · discovery", () => {
  it("distinguishes an exec thread from its editor parent while preserving older editor records", async () => {
    for (const id of ["child", "editor"]) {
      const path = rollout(id, []);
      const payload = { id, cwd: workdir, originator: "codex_vscode", source: id === "child" ? "exec" : undefined };
      writeFileSync(path, JSON.stringify({ type: "session_meta", payload }) + "\n");
    }
    const endpoints = await adapter().discover();
    expect(Object.fromEntries(endpoints.map(e=>[e.nativeSessionId, e.host]))).toEqual({child:"headless",editor:"vscode_cli"});
  });

  it("lists real threads with workdir, host and a human title; skips subagent threads and injected context", async () => {
    rollout("t-main", [said("user", "# AGENTS.md instructions for /x\n..."), said("user", "&#x20;修复 <b>门禁</b>"), said("assistant", "ok")]);
    rollout("t-ide", [said("user", "<ide_opened_file>/a/b.ts</ide_opened_file>\n看看这个文件")]);
    rollout("t-link", [said("user", "[Chat thread](codex://threads/01a1) 接着这个线程做")]);
    const day = join(home, "sessions", "2026", "11", "18");
    writeFileSync(
      join(day, "rollout-2026-11-18T09-00-00-t-sub.jsonl"),
      JSON.stringify({ type: "session_meta", payload: { id: "t-sub", cwd: workdir, thread_source: "subagent" } }) + "\n",
    );
    const found = await adapter().discover();
    expect(found.map((e) => e.nativeSessionId).sort()).toEqual(["t-ide", "t-link", "t-main"]);
    const main = found.find((e) => e.nativeSessionId === "t-main")!;
    expect(main).toMatchObject({
      provider: "codex",
      adapterId: "codex-native",
      host: "headless",
      workdir,
      attached: false,
      displayName: "修复 <b>门禁</b>",
      suggestedSessionKey: "codex:t-main",
    });
    expect(found.find((e) => e.nativeSessionId === "t-ide")!.displayName).toBe("看看这个文件");
    expect(found.find((e) => e.nativeSessionId === "t-link")!.displayName).toBe("Chat thread 接着这个线程做");
  });

  it("follows the newest forked Codex rollout for a thread, not the frozen original", async () => {
    const day = join(home, "sessions", "2026", "11", "18");
    mkdirSync(day, { recursive: true });
    const root = join(day, "rollout-2026-11-18T10-00-00-t-fork.jsonl");
    const fork = join(day, "rollout-2026-11-18T12-00-00-t-fork_01a1dead-beef-0000-0000-000000000001.jsonl");
    const meta = { type: "session_meta", payload: { id: "t-fork", cwd: workdir, originator: "codex_exec" } };
    writeFileSync(root, JSON.stringify(meta) + "\n" + JSON.stringify(said("user", "old file")) + "\n");
    writeFileSync(fork, JSON.stringify(meta) + "\n" + JSON.stringify(said("user", "new fork")) + "\n");
    const old = new Date(Date.now() - 600_000);
    const recent = new Date(Date.now() - 1_000);
    utimesSync(root, old, old);
    utimesSync(fork, recent, recent);
    const dialect = codexDialect(join(home, "sessions"));
    expect(await dialect.locate("t-fork")).toBe(fork);
    const found = await adapter().discover();
    expect(found.filter((e) => e.nativeSessionId === "t-fork")).toHaveLength(1);
    expect(found.find((e) => e.nativeSessionId === "t-fork")!.displayName).toBe("new fork");
  });
});

describe.skipIf(!posix)("NativeTurnAdapter · readiness", () => {
  it.runIf(["darwin", "linux"].includes(process.platform))("distinguishes external writers from readers, own children and released handles", async () => {
    const paths = ["reading", "writing", "updating"].map(id => rollout(id, [event("task_complete")]));
    const fds = paths.map((path, i) => openSync(path, ["r", "a", "r+"][i]!));
    // A real process holds all three descriptors without running a model.
    const holder = spawn("/bin/sleep", ["20"], { stdio: ["ignore", "ignore", "ignore", ...fds] });
    fds.forEach(fd => closeSync(fd));
    const writers = (excluded = new Set<number>()) => openTranscripts(paths, excluded, "sleep");
    try {
      await once(holder, "spawn");
      const pid = holder.pid!;
      expect(await writers()).toEqual(new Map([[paths[1], pid], [paths[2], pid]]));
      expect(await writers(new Set([pid]))).toEqual(new Map());
      expect(await adapter().readiness(session("writing"))).toEqual({ ready: true });
    } finally {
      if (holder.kill()) await once(holder, "exit");
    }
    expect(await writers()).toEqual(new Map());
  });

  it("is ready for an idle session and offline with the concrete cause otherwise", async () => {
    rollout("t1", [said("user", "hi")]);
    const a = adapter();
    expect(await a.readiness(session("t1"))).toEqual({ ready: true });
    expect(await a.readiness(session("t1", { workdir: join(workdir, "gone") }))).toMatchObject({ ready: false, reason: "offline", detail: expect.stringContaining("working directory missing") });
    expect(await a.readiness(session("nope"))).toMatchObject({ reason: "offline", detail: "native session transcript not found" });
    expect(await adapter({ binary: null }).readiness(session("t1"))).toMatchObject({ reason: "offline", detail: "codex CLI not found" });
  });

  it("holds active external turns without a hidden queue fallback", async () => {
    const path = rollout("t2", [event("task_started"), said("user", "hi"), said("assistant", "hello"), event("task_complete")]);
    const holder = spawn("tail", ["-f", path], { stdio: "ignore" });
    try {
      expect(await adapter().readiness(session("t2"))).toEqual({ ready: true });
      appendFileSync(path, JSON.stringify(event("task_started")) + "\n");
      age(path, 120_000);
      expect(await adapter().readiness(session("t2"))).toMatchObject({ ready: false, reason: "attached" });
    } finally {
      holder.kill();
      await new Promise((r) => holder.once("exit", r));
    }
    // Losing the holder does not prove its open turn ended.
    expect(await adapter().readiness(session("t2"))).toMatchObject({ reason: "attached" });
    appendFileSync(path, JSON.stringify(event("task_complete")) + "\n");
    age(path, 120_000);
    expect(await adapter().readiness(session("t2"))).toEqual({ ready: true });
  });

  it("Keelbay's own turn left open (interrupted mid-turn) never blocks the next delivery", async () => {
    const path = rollout("t2b", []);
    const a = adapter();
    await a.inject(session("t2b"), message("msg_o"), query("msg_o", "x"));
    await until(() => ends[0]);
    appendFileSync(path, JSON.stringify(event("task_started")) + "\n");
    age(path, -1); // same moment as Keelbay's own turn end
    expect(await a.readiness(session("t2b"))).toEqual({ ready: true });
  });

  it("holds on fresh external writes but recognizes its own finished turn", async () => {
    const path = rollout("t3", [said("user", "hi")]);
    appendFileSync(path, JSON.stringify(said("user", "typed in the TUI just now")) + "\n");
    expect(await adapter().readiness(session("t3"))).toMatchObject({ ready: false, reason: "attached" });

    rollout("t4", [said("user", "hi")]);
    const a = adapter();
    await a.inject(session("t4"), message("msg_a"), query("msg_a", "ping"));
    await until(() => ends[0]);
    expect(await a.readiness(session("t4"))).toEqual({ ready: true });
  });

  it("without a queue fallback, an open turn elsewhere still holds", async () => {
    const path = rollout("t2h", [said("user", "hi"), event("task_started")]);
    age(path, 120_000);
    const noQueue = new NativeTurnAdapter({
      id: "codex-native",
      dialect: codexDialect(join(home, "sessions")),
      cli: { ...codexCli, binary: async () => FAKE },
      mcp: { command: "node", args: ["/opt/keelbay-mcp.mjs", "--daemon", "http://127.0.0.1:1"] },
      onTurnEnd: (end) => ends.push(end),
    });
    expect(await noQueue.readiness(session("t2h"))).toMatchObject({
      ready: false,
      reason: "attached",
      detail: "a turn is running in another client",
    });
  });
});

describe.skipIf(!posix)("NativeTurnAdapter · titles", () => {
  it("reads the Codex thread name (newest wins) and renames through the app server", async () => {
    rollout("t10", [said("user", "first thing typed")]);
    const a = adapter();
    expect((await a.discover()).find((e) => e.nativeSessionId === "t10")!.displayName).toBe("first thing typed");
    expect((await a.readNative(session("t10"), 0)).title).toBeUndefined();

    writeFileSync(index(), [{ id: "t10", thread_name: "Old name" }, { id: "other", thread_name: "x" }, { id: "t10", thread_name: "Named in the app" }].map((e) => JSON.stringify(e)).join("\n") + "\n");
    age(index(), 5_000);
    expect((await a.discover()).find((e) => e.nativeSessionId === "t10")!.displayName).toBe("Named in the app");
    expect((await a.readNative(session("t10"), 0)).title).toBe("Named in the app");

    await a.rename(session("t10"), "Renamed in Keelbay");
    const last = JSON.parse(readFileSync(index(), "utf8").trim().split("\n").pop()!);
    expect(last).toMatchObject({ id: "t10", thread_name: "Renamed in Keelbay" });
    expect((await a.readNative(session("t10"), 0)).title).toBe("Renamed in Keelbay");
  });

  it("a rename the app server refuses is an error, not a silent no-op", async () => {
    process.env.FAKE_CODEX_MODE = "fail";
    rollout("t11", []);
    await expect(adapter().rename(session("t11"), "x")).rejects.toThrow("thread not found");
    await expect(adapter({ binary: null }).rename(session("t11"), "x")).rejects.toThrow("codex CLI not found");
  });
});

describe.skipIf(!posix)("NativeTurnAdapter · a turn", () => {
  it("resumes the native thread in its workdir with Keelbay MCP mounted, is busy while running, then reads back proof and reply", async () => {
    process.env.FAKE_CODEX_TURN_MS = "300";
    rollout("t5", [
      { type: "turn_context", payload: { sandbox_policy: { type: "read-only" } } },
      said("user", "earlier question"),
      said("assistant", "earlier answer"),
      { type: "turn_context", payload: { approval_policy: "never", sandbox_policy: { type: "workspace-write", network_access: true } } },
    ]);
    const a = adapter();
    const s = session("t5");

    const result = await a.inject(s, message("msg_q1"), query("msg_q1", "请评审方案"));
    expect(result).toEqual({ ok: true, proof: "submitted", nativeMessageId: "t5", running: true });
    expect(await a.readiness(s)).toMatchObject({ ready: false, reason: "busy" });

    const [{ argv, cwd }] = readFileSync(argsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(argv.slice(0, 3)).toEqual(["exec", "--json", "--skip-git-repo-check"]);
    expect(argv.slice(-3)).toEqual(["resume", "t5", "-"]);
    expect(argv).toContain(`mcp_servers.keelbay.args=["/opt/keelbay-mcp.mjs","--daemon","http://127.0.0.1:1","--session","s_t5"]`);
    // the session's own latest sandbox, which a bare `exec resume` would drop to read-only
    expect(argv).toContain(`sandbox_mode="workspace-write"`);
    expect(argv).toContain("sandbox_workspace_write.network_access=true");
    expect(argv.join(" ")).not.toMatch(/approval_policy|ask-for-approval|bypass-approvals/);
    expect(realpathSync(cwd)).toBe(realpathSync(workdir));

    expect(await until(() => ends[0])).toEqual({ sessionId: "s_t5", ok: true, error: undefined });
    expect(await a.verify(s, message("msg_q1"))).toMatchObject({ status: "present" });
    expect(await a.verify(s, message("msg_other"))).toMatchObject({ status: "unknown" });

    const first = await a.readNative(s, 0);
    expect(first.observations.map((o) => [o.kind, o.text.split("\n").pop()])).toEqual([
      ["input", "earlier question"],
      ["output", "earlier answer"],
      ["turn_started", ""],
      ["input", "请评审方案"],
      ["output", "ACK msg_q1"],
      ["turn_completed", ""],
    ]);
    expect(first.source).toContain("-t5.jsonl");

    process.env.FAKE_CODEX_TURN_MS = "10";
    await a.inject(s, message("msg_q2"), query("msg_q2", "第二轮"));
    await until(() => ends[1]);
    const next = await a.readNative(s, first.cursor);
    expect(next.observations.map((o) => o.kind)).toEqual(["turn_started", "input", "output", "turn_completed"]);
    expect(next.observations[2]!.text).toBe("ACK msg_q2");
    expect((await a.readNative(s, next.cursor)).observations).toEqual([]);
  });

  it("a session that never stated a sandbox gets no override", async () => {
    rollout("t9", []);
    await adapter().inject(session("t9"), message("msg_p"), query("msg_p", "x"));
    await until(() => ends[0]);
    const [{ argv }] = readFileSync(argsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(argv.some((a: string) => a.startsWith("sandbox_mode="))).toBe(false);
  });

  it("a turn the model fails is reported at turn end with the CLI's reason", async () => {
    process.env.FAKE_CODEX_MODE = "fail";
    rollout("t6", []);
    const a = adapter();
    expect(await a.inject(session("t6"), message("msg_f"), query("msg_f", "x"))).toMatchObject({ ok: true });
    expect(await until(() => ends[0])).toEqual({ sessionId: "s_t6", ok: false, error: "model refused" });
    const read = await a.readNative(session("t6"), 0);
    expect(read.observations.map((o) => o.kind)).toEqual(["turn_started","input","turn_failed"]);
  });

  it("a CLI that dies before starting is a non-retryable failure carrying its stderr", async () => {
    process.env.FAKE_CODEX_MODE = "crash";
    rollout("t7", []);
    const result = await adapter().inject(session("t7"), message("msg_c"), query("msg_c", "x"));
    expect(result).toEqual({ ok: false, retryable: false, error: "Error: thread/resume failed: no rollout found for thread id t7" });
  });

  it("A19 parks an explicit writer refusal and never silently queues", async () => {
    process.env.FAKE_CODEX_MODE = "writer";
    rollout("t7w", []);
    const result = await adapter().inject(session("t7w"), message("msg_w"), query("msg_w", "x"));
    expect(result).toMatchObject({ ok: false, hold: "attached", rejectedBeforeStart: true });
    expect(ends).toEqual([]);
  });

  it("a silent turn is uncertain, can be interrupted, and remains unknown on transcript miss", async () => {
    process.env.FAKE_CODEX_MODE = "silent";
    rollout("t8", []);
    const a = adapter({ startTimeoutMs: 300 });
    const s = session("t8");
    expect(await a.inject(s, message("msg_s"), query("msg_s", "x"))).toEqual({ ok: false, uncertain: true, error: "the turn did not report a start in time" });
    expect(await a.verify(s, message("msg_s"))).toEqual({ status: "unknown", error: "turn still starting" });
    expect(a.interrupt(s.id)).toBe(true);
    expect(await until(() => ends[0])).toMatchObject({ sessionId: s.id });
    expect(a.isRunning(s.id)).toBe(false);
    expect(await a.verify(s, message("msg_s"))).toMatchObject({ status: "unknown" });
    expect(a.interrupt(s.id)).toBe(false);
  });
});

describe("cleanHostMarkup", () => {
  it("strips citation and rollout chrome while keeping the human reply", async () => {
    const { cleanHostMarkup } = await import("./transcripts.js");
    const raw =
      "切到了。\n<oai-mem-citation>note</oai-mem-citation>\n<rollout_ids>01a1e7fc</rollout_ids>\n继续。";
    expect(cleanHostMarkup(raw)).toBe("切到了。\n继续。");
    expect(cleanHostMarkup('<external_codex_apps_open_page>{"page_id":null}</external_codex_apps_open_page>\n切换了么')).toBe(
      "切换了么",
    );
  });
});

describe("claudeDialect", () => {
  it("keeps typed input and replies, drops sidechains/meta/slash-command plumbing, and surfaces API errors as failed turns", async () => {
    const root = mkdtempSync(join(tmpdir(), "keelbay-claude-"));
    mkdirSync(join(root, "-tmp-w"));
    const base = { sessionId: "c1", cwd: "/tmp/w", entrypoint: "sdk-cli", timestamp: "2026-11-18T10:00:00Z" };
    const records = [
      { ...base, type: "user", uuid: "u1", message: { role: "user", content: "<command-name>/clear</command-name>" } },
      { ...base, type: "user", uuid: "u2", permissionMode: "acceptEdits", message: { role: "user", content: "[原始消息 · v1 · msg_x]\n请实现" } },
      { ...base, type: "user", uuid: "u3", isMeta: true, message: { role: "user", content: "meta" } },
      { ...base, type: "assistant", uuid: "a1", isSidechain: true, message: { content: [{ type: "text", text: "subagent" }] } },
      { ...base, type: "assistant", uuid: "a2", message: { content: [{ type: "tool_use", name: "x" }, { type: "text", text: "完成" }] } },
      { ...base, type: "assistant", uuid: "a3", isApiErrorMessage: true, error: "authentication_failed", message: { content: [{ type: "text", text: "API Error: 403" }] } },
    ];
    const path = join(root, "-tmp-w", "c1.jsonl");
    writeFileSync(path, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const dialect = claudeDialect(root);
    expect(await dialect.locate("c1")).toBe(path);
    expect(await dialect.describe(path)).toMatchObject({ nativeSessionId: "c1", workdir: "/tmp/w", host: "headless", title: "[原始消息 · v1 · msg_x] 请实现" });
    const { observations } = await readTranscript(dialect, path, 0);
    expect(observations.map((o) => [o.nativeEventId, o.kind, o.text])).toEqual([
      ["u2", "input", "[原始消息 · v1 · msg_x]\n请实现"],
      ["a2", "output", "完成"],
      ["a3", "turn_failed", "API Error: 403"],
    ]);
    expect(await readPolicy(dialect, path)).toEqual({ permissionMode: "acceptEdits" });
    expect(await turnState(dialect, path)).toBe("closed");
    expect(claudeCli.args({ nativeSessionId: "c1", mcp: { command: "node", args: ["m.mjs"] }, policy: { permissionMode: "acceptEdits" } })).toEqual(
      expect.arrayContaining(["--resume", "c1", "--permission-mode", "acceptEdits", "--allowedTools", "mcp__keelbay"]),
    );
  });

  it("knows whether a turn is running: open through tool calls, closed at a final stop or an interrupt", async () => {
    const root = mkdtempSync(join(tmpdir(), "keelbay-claude-"));
    mkdirSync(join(root, "-tmp-w"));
    const path = join(root, "-tmp-w", "c2.jsonl");
    const base = { sessionId: "c2", cwd: "/tmp/w", timestamp: "2026-11-18T10:00:00Z" };
    const dialect = claudeDialect(root);
    const add = (record: Record<string, unknown>) => appendFileSync(path, JSON.stringify({ ...base, ...record }) + "\n");
    add({ type: "user", message: { content: "看看测试" } });
    expect(await turnState(dialect, path)).toBe("open");
    add({ type: "assistant", message: { stop_reason: "tool_use", content: [{ type: "tool_use" }] } });
    add({ type: "user", message: { content: [{ type: "tool_result" }] } });
    add({ type: "last-prompt", lastPrompt: "看看测试" });
    expect(await turnState(dialect, path)).toBe("open");
    add({ type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "text", text: "都过了" }] } });
    add({ type: "user", message: { content: "<command-name>/rename</command-name>" } });
    expect(await turnState(dialect, path)).toBe("closed");
    add({ type: "user", message: { content: "再跑一次" } });
    add({ type: "user", message: { content: [{ type: "text", text: "[Request interrupted by user]" }] } });
    expect(await turnState(dialect, path)).toBe("closed");
  });

  it("titles: a /rename outranks the generated title; renaming appends the record Claude's /rename writes", async () => {
    const root = mkdtempSync(join(tmpdir(), "keelbay-claude-"));
    mkdirSync(join(root, "-tmp-w"));
    const path = join(root, "-tmp-w", "c3.jsonl");
    const base = { sessionId: "c3", cwd: "/tmp/w", timestamp: "2026-11-18T10:00:00Z" };
    writeFileSync(path, JSON.stringify({ ...base, type: "user", message: { content: "帮我看下日志" } }) + "\n");
    const dialect = claudeDialect(root);
    expect((await dialect.describe(path))!.title).toBe("帮我看下日志");
    appendFileSync(path, JSON.stringify({ type: "ai-title", aiTitle: "Log triage", sessionId: "c3" }) + "\n");
    expect(await dialect.title(path, "c3")).toBe("Log triage");
    appendFileSync(path, JSON.stringify({ type: "custom-title", customTitle: "日志排查", sessionId: "c3" }) + "\n");
    appendFileSync(path, JSON.stringify({ type: "ai-title", aiTitle: "Log triage", sessionId: "c3" }) + "\n");
    expect(await dialect.title(path, "c3")).toBe("日志排查");
    expect((await dialect.describe(path))!.title).toBe("日志排查");

    await claudeCli.rename({ binary: "claude", nativeSessionId: "c3", transcript: path, title: "Keelbay 改的名" });
    expect(JSON.parse(readFileSync(path, "utf8").trim().split("\n").pop()!)).toEqual({ type: "custom-title", customTitle: "Keelbay 改的名", sessionId: "c3" });
    expect(await dialect.title(path, "c3")).toBe("Keelbay 改的名");
  });
});

describe("readTranscript", () => {
  it("leaves a torn trailing line for the next read", async () => {
    home = mkdtempSync(join(tmpdir(), "keelbay-native-"));
    const path = join(home, "t.jsonl");
    const whole = JSON.stringify(said("user", "one")) + "\n";
    const torn = JSON.stringify(said("assistant", "two"));
    writeFileSync(path, whole + torn.slice(0, 20));
    const dialect = codexDialect(home);
    const a = await readTranscript(dialect, path, 0);
    expect(a.observations.map((o) => o.text)).toEqual(["one"]);
    expect(a.cursor).toBe(Buffer.byteLength(whole));
    appendFileSync(path, torn.slice(20) + "\n");
    const b = await readTranscript(dialect, path, a.cursor);
    expect(b.observations.map((o) => o.text)).toEqual(["two"]);
    expect(b.observations[0]!.nativeEventId).toBe(`L${a.cursor}`);
  });
});

it("distinguishes blocked planning and submission from an ordinary tool error", () => {
  const denied = (tool: string, server = "keelbay", message = "interactive approval is unavailable in exec mode") =>
    codexCli.signal({type:"item.completed", item:{type:"mcp_tool_call", status:"failed", server, tool, error:{message}}});
  expect(denied("keelbay_plan_set")?.failed).toBe("tool_approval_required");
  expect(denied("keelbay_work_accept")?.failed).toBe("tool_approval_required");
  expect(denied("keelbay_work_submit")?.failed).toBe("result_approval_required");
  expect(denied("keelbay_plan_set","another")).toBeUndefined();
  expect(denied("keelbay_plan_set","keelbay","ordinary error")).toBeUndefined();
});

it("keeps line boundaries relative to observations even after selecting the recent tail", async () => {
  const path = rollout("damaged", Array.from({ length: 23 }, (_, n) => said("user", "q" + n)));
  const answer = (n: number) => JSON.stringify(said("assistant", "r" + n)) + "\n";
  const write = (s: string | Buffer) => appendFileSync(path, s);
  write("bad\n\n" + JSON.stringify(event("token_count")) + "\n" + answer(1));
  write(Buffer.concat([Buffer.from('{"id":"'), Buffer.from([0xff]), Buffer.from('"}\n')]));
  write("bad again\n" + answer(2));
  const a = adapter(), s = session("damaged");
  const first = await a.readNative(s, 0);
  expect(first).toMatchObject({ gaps: 3, recentOnly: true });
  expect(first.observations).toHaveLength(20);
  expect(first.observations.slice(-3).map(o => [o.text, o.pageGapsBefore])).toEqual([["q22", 0], ["r1", 1], ["r2", 3]]);
  write('{"payload":"' + "x".repeat(8 * 1024 * 1024) + '"}\n' + answer(3));
  const over = await a.readNative(s, first.cursor, first);
  expect(over).toMatchObject({ observations: [], gaps: 1, progress: "more" });
  const after = await a.readNative(s, over.cursor, over);
  expect(after).toMatchObject({ observations: [{ text: "r3" }], gaps: 0, progress: "complete" });
});

describe("a native file replaced between identifying the session and using its contents", () => {
  it.each(["sync", "index", "verify", "submit", "rename"] as const)("rejects an unverified record during %s", async mode => {
    const id = "switch", dialect = codexDialect(join(home, "sessions"));
    const body = query("msg_issue", "check the numbers");
    const right = rollout(id, [said("user", "original input")]);
    const other = rollout("foreign", [said("user", body), said("assistant", "private answer")]);
    if (mode === "sync") {
      renameSync(right, right + ".saved");
      renameSync(other, right);
    }
    const describe = dialect.describe.bind(dialect);
    let switched = false;
    dialect.describe = async (...args) => {
      if (mode === "sync" && !switched) renameSync(right + ".saved", right);
      const meta = await describe(...args);
      if (mode !== "sync" && !switched) renameSync(other, right);
      switched = true;
      return meta;
    };
    const a = adapter({ dialect }), s = session(id);
    if (mode === "sync") await expect(a.readNative(s, 0)).rejects.toThrow(/native_identity_changed|record_changed_during_read/);
    else if (mode === "index") await expect(a.readHistory(s)).rejects.toThrow(/native_identity_changed|record_changed_during_read/);
    else if (mode === "verify") expect(await a.verify(s, message("msg_issue"), "", body)).toMatchObject({ status: "unknown" });
    else if (mode === "rename") {
      await expect(a.rename(s, "new name")).rejects.toThrow("record_changed_during_read");
      expect(() => readFileSync(index(), "utf8")).toThrow();
    } else {
      expect(await a.inject(s, message("msg_issue"), body)).toMatchObject({ ok: false, rejectedBeforeStart: true, hold: "identity_changed" });
      expect(a.isRunning(s.id)).toBe(false);
      expect(() => readFileSync(argsLog, "utf8")).toThrow();
    }
    expect(switched).toBe(true);
    if (mode === "sync") expect((await a.readNative(s, 0)).observations.map(e => e.text)).toEqual(["original input"]);
    else await expect(a.readHistory(s)).rejects.toThrow("native_identity_changed");
  });

  it("honors the original read boundary during an ordinary append and resumes from the exact cursor", async () => {
    const id = "appending", path = rollout(id, [said("user", "first")]);
    const dialect = codexDialect(join(home, "sessions")), describe = dialect.describe.bind(dialect);
    let appended = false;
    dialect.describe = async (...args) => {
      const meta = await describe(...args);
      if (!appended) appendFileSync(path, JSON.stringify(said("assistant", "second")) + "\n");
      appended = true;
      return meta;
    };
    const a = adapter({ dialect }), s = session(id);
    const first = await a.readHistory(s);
    const second = await a.readHistory(s, first);
    expect(first.observations.map(e => e.text)).toEqual(["first"]);
    expect(second.observations.map(e => e.text)).toEqual(["second"]);
    expect(second.version).toBe(first.version);
    expect(second.reset).toBe(false);
  });
});

it("keeps non-text user boundaries distinct from internal tool returns and title text", async () => {
  const claude = claudeDialect(home);
  const read = (content: unknown) => claude.parse({ type: "user", message: { content } }, 4);
  expect(read([{ type: "tool_result", content: [{ type: "image" }] }])).toEqual([]);
  for (const type of ["image", "document"]) {
    const file = { type, source: { data: "private" } };
    expect(read([file])).toEqual([{ nativeEventId: "L4", nativeTime: "", kind: "input", text: "" }]);
    expect(read([file, { type: "text", text: "Describe this" }])[0]?.text).toBe("Describe this");
  }
  const image = { type: "input_image", image_url: "private" };
  const file = rollout("first", [{type: "response_item", payload: {type: "message", role: "user", content: [image]}},
    said("user", "Readable title")]);
  const codex = codexDialect(home);
  expect((await codex.describe(file))?.title).toBe("Readable title");
  expect((await readTranscript(codex, file, 0)).observations.map(o => [o.kind,o.text])).toEqual([
    ["input", ""], ["input", "Readable title"],
  ]);
});

describe.skipIf(!posix)("process-group detached cleanup", () => {
  const isAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("AppServerConnection.open spawns detached and kills child + grandchild process group on close()", async () => {
    const { AppServerConnection } = await import("./app-server.js");
    const grandchildFile = join(home, "app-server-grandchild.pid");
    const script = join(home, "fake-app-server.mjs");
    writeFileSync(
      script,
      `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import readline from "node:readline";
const gc = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(grandchildFile)}, String(gc.pid));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  try {
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
    }
  } catch {}
});
`,
      { mode: 0o755 },
    );
    const conn = await AppServerConnection.open(script, { cwd: workdir, timeoutMs: 5000 });
    const childPid = conn.pid!;
    const gcPid = Number(await until(() => {
      try {
        const txt = readFileSync(grandchildFile, "utf8").trim();
        return txt ? txt : undefined;
      } catch {
        return undefined;
      }
    }));
    expect(isAlive(childPid)).toBe(true);
    expect(isAlive(gcPid)).toBe(true);
    try {
      conn.close();
      await until(() => (!isAlive(childPid) && !isAlive(gcPid) ? true : undefined), 3000);
      expect(isAlive(childPid)).toBe(false);
      expect(isAlive(gcPid)).toBe(false);
    } finally {
      for (const pid of [gcPid, childPid]) {
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
    }
  });

  it("NativeTurnAdapter spawns detached and kills child + grandchild process group on interrupt()", async () => {
    const grandchildFile = join(home, "turn-grandchild.pid");
    const script = join(home, "fake-turn-cli.mjs");
    writeFileSync(
      script,
      `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const gc = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(grandchildFile)}, String(gc.pid));
process.stdin.resume();
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "t-pg" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "turn.started" }) + "\\n");
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );
    rollout("t-pg", [said("user", "hi")]);
    const a = adapter({ binary: script, startTimeoutMs: 5000 });
    const s = session("t-pg");
    const inj = await a.inject(s, message("msg_pg"), query("msg_pg", "run"));
    expect(inj.ok).toBe(true);
    const gcPid = Number(await until(() => {
      try {
        const txt = readFileSync(grandchildFile, "utf8").trim();
        return txt ? txt : undefined;
      } catch {
        return undefined;
      }
    }));
    expect(isAlive(gcPid)).toBe(true);
    try {
      a.interrupt(s.id);
      await until(() => (!isAlive(gcPid) && !a.isRunning(s.id) ? true : undefined), 3000);
      expect(isAlive(gcPid)).toBe(false);
      expect(a.isRunning(s.id)).toBe(false);
    } finally {
      try { process.kill(gcPid, "SIGKILL"); } catch {}
    }
  });
});
