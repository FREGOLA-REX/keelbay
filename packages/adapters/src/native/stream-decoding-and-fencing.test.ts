import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { Delivery, Message, Session } from "@keelbay/core";
import { afterEach, describe, expect, it } from "vitest";
import { antigravityCli, claudeCli, codexCli } from "./clis.js";
import { sliceTailSafe, stderrTail } from "./diagnostics.js";
import { NativeTurnAdapter, type TurnEnd, type TurnProgressAdapterEvent } from "./native-turn-adapter.js";
import { antigravityDialect, codexDialect } from "./transcripts.js";
import { seedHome } from "./fixtures/antigravity-session.js";

const posix = process.platform !== "win32";
const dirs: string[] = [];

function makeTemp(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeExecutableScript(dir: string, name: string, source: string) {
  const scriptPath = join(dir, name);
  writeFileSync(scriptPath, `#!/usr/bin/env node\n${source}`, { mode: 0o755 });
  return scriptPath;
}

function seedCodexRollout(home: string, id: string, cwd: string) {
  const day = join(home, "sessions", "2026", "12", "27");
  mkdirSync(day, { recursive: true });
  const path = join(day, `rollout-2026-12-27T01-00-00-${id}.jsonl`);
  const lines = [
    { timestamp: "2026-12-27T01:00:00Z", type: "session_meta", payload: { id, cwd, originator: "codex_exec" } },
    {
      timestamp: "2026-12-27T01:00:01Z",
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "init" }] },
    },
    {
      timestamp: "2026-12-27T01:00:02Z",
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
    },
  ];
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const old = new Date(Date.now() - 600_000);
  utimesSync(path, old, old);
  return path;
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = fn();
    if (val !== undefined) return val;
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 15));
  }
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("STREAM-KEELBAY-01 · UTF-8 streaming, diagnostics & CLI progress whitelist", () => {
  it("sliceTailSafe and stderrTail never start on an orphaned UTF-16 low surrogate", () => {
    // '🚀' is 2 UTF-16 code units (\uD83D\uDE80). Taking the last 3 code units of "AB🚀X" cuts inside '🚀'.
    const sample = "AB🚀X";
    const safe = sliceTailSafe(sample, 2);
    expect(safe).toBe("X");
    expect(safe.charCodeAt(0) < 0xdc00 || safe.charCodeAt(0) > 0xdfff).toBe(true);

    const stream = new PassThrough();
    const read = stderrTail(stream);
    // Push 3999 'a' + '🚀' + 'Z' = 4002 UTF-16 code units; raw slice(-4000) would start at low surrogate of '🚀'.
    stream.write("a".repeat(3999) + "🚀Z");
    stream.end();
    const tail = read();
    expect(tail.endsWith("Z")).toBe(true);
    const first = tail.charCodeAt(0);
    expect(first < 0xdc00 || first > 0xdfff).toBe(true);
  });

  it("codexCli.progress enforces public whitelist and drops reasoning & raw command arguments", () => {
    expect(codexCli.progress?.({ type: "item.completed", item: { type: "reasoning", text: "SECRET_THOUGHT" } })).toBeUndefined();
    expect(codexCli.progress?.({ type: "item.agent_message.delta", delta: "中文片段", item_id: "i1" })).toEqual({
      kind: "text_delta",
      text: "中文片段",
      itemId: "i1",
    });
    expect(
      codexCli.progress?.({
        type: "item.started",
        item: { type: "command_execution", id: "c1", command: "curl -H 'Authorization: Bearer SECRET'" },
      }),
    ).toEqual({
      kind: "tool",
      tool: { id: "c1", name: "shell", status: "running" },
    });
    expect(
      codexCli.progress?.({
        type: "item.completed",
        item: {
          type: "mcp_tool_call",
          id: "m1",
          server: "keelbay",
          tool: "keelbay_room",
          arguments: { secret: "NEVER_LEAK" },
          status: "completed",
        },
      }),
    ).toEqual({
      kind: "tool",
      tool: { id: "m1", name: "keelbay.keelbay_room", status: "completed" },
    });
  });

  it("claudeCli.progress enforces public whitelist and drops thinking blocks & raw tool inputs", () => {
    expect(
      claudeCli.progress?.({
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "PRIVATE_CHAIN" } },
      }),
    ).toBeUndefined();
    expect(
      claudeCli.progress?.({
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "你好🚀" } },
      }),
    ).toEqual({
      kind: "text_delta",
      text: "你好🚀",
      itemId: undefined,
    });
    expect(
      claudeCli.progress?.({
        type: "assistant",
        uuid: "u1",
        message: {
          id: "msg_1",
          content: [
            { type: "thinking", thinking: "DO_NOT_SHOW" },
            { type: "redacted_thinking", data: "CIPHERTEXT" },
            { type: "tool_use", id: "t1", name: "mcp__keelbay__keelbay_room", input: { token: "SECRET_ARG" } },
            { type: "text", text: "公开结论" },
          ],
        },
      }),
    ).toEqual([
      { kind: "tool", tool: { id: "t1", name: "mcp__keelbay__keelbay_room", status: "running" } },
      { kind: "text_delta", text: "公开结论", itemId: "msg_1", isFinalItemText: true },
    ]);
  });

  it.skipIf(!posix)(
    "decodes 1-byte and 2-byte split Chinese/Emoji stdout chunks with zero U+FFFD and parses trailing newline-less JSON",
    async () => {
      const home = makeTemp("keelbay-utf8-home-");
      const workdir = makeTemp("keelbay-utf8-work-");
      seedCodexRollout(home, "utf8-sess", workdir);

      const expectedText = "中文流式解码校验：跨1字节与2字节边界零乱码 🚀🧪🔥 结束";
      const fakeBin = makeExecutableScript(
        home,
        "fake-utf8-codex.mjs",
        `
        process.stdin.resume();
        process.stdin.on("end", async () => {
          const lines = [
            JSON.stringify({ type: "turn.started" }) + "\\n",
            JSON.stringify({ type: "item.completed", item: { type: "reasoning", text: "PRIVATE_REASONING" } }) + "\\n",
            JSON.stringify({ type: "item.agent_message.delta", item_id: "a1", delta: ${JSON.stringify(expectedText.slice(0, 14))} }) + "\\n",
            JSON.stringify({ type: "item.agent_message.delta", item_id: "a1", delta: ${JSON.stringify(expectedText.slice(14))} }) + "\\n",
            // Intentionally emit final JSON line WITHOUT trailing newline!
            JSON.stringify({ type: "turn.completed" })
          ];
          const buf = Buffer.from(lines.join(""), "utf8");
          let i = 0;
          let step = 1;
          while (i < buf.length) {
            const slice = buf.subarray(i, Math.min(buf.length, i + step));
            process.stdout.write(slice);
            i += slice.length;
            step = step === 1 ? 2 : 1;
            await new Promise((r) => setTimeout(r, 1));
          }
          process.exit(0);
        });
        `,
      );

      const ends: TurnEnd[] = [];
      const progress: TurnProgressAdapterEvent[] = [];
      const adapter = new NativeTurnAdapter({
        id: "codex-native",
        dialect: codexDialect(join(home, "sessions")),
        cli: { ...codexCli, binary: async () => fakeBin },
        mcp: { command: process.execPath, args: [] },
        onTurnEnd: (e) => ends.push(e),
        onTurnProgress: (ev) => progress.push(ev),
        startTimeoutMs: 5000,
      });

      const session: Session = {
        id: "s_utf8",
        workspaceId: "default",
        provider: "codex",
        harness: "cli",
        host: "headless",
        nativeIdentity: "utf8-sess",
        displayName: "UTF8",
        alias: "utf8",
        communicationEnabled: true,
        adapterId: "codex-native",
        workdir,
        bindingEpoch: 1,
      };
      const delivery = { id: "d_utf8", conversationId: "room_1", submissionId: "run_utf8", channel: "headless_resume" } as Delivery;
      const result = await adapter.inject(session, { id: "m_utf8", conversationId: "room_1" } as Message, "hello", delivery);
      expect(result.ok).toBe(true);
      await waitFor(() => ends[0]);
      expect(ends[0]!.ok).toBe(true);

      const assembled = progress
        .filter((e) => e.delta.kind === "text_delta")
        .map((e) => (e.delta.kind === "text_delta" ? e.delta.text : ""))
        .join("");
      expect(assembled).toBe(expectedText);
      expect(assembled.includes("\uFFFD")).toBe(false);
      expect(JSON.stringify(progress)).not.toContain("PRIVATE_REASONING");
    },
  );

  it.skipIf(!posix)(
    "skips >16 MiB oversized stdout noise line without OOM and still processes subsequent valid JSON",
    async () => {
      const home = makeTemp("keelbay-bigline-home-");
      const workdir = makeTemp("keelbay-bigline-work-");
      seedCodexRollout(home, "big-sess", workdir);

      const fakeBin = makeExecutableScript(
        home,
        "fake-bigline-codex.mjs",
        `
        process.stdin.resume();
        process.stdin.on("end", async () => {
          const writeAsync = (data) =>
            new Promise((resolve) => {
              if (process.stdout.write(data)) resolve();
              else process.stdout.once("drain", resolve);
            });
          const chunk = Buffer.alloc(1024 * 1024, "x");
          for (let i = 0; i < 17; i += 1) await writeAsync(chunk);
          await writeAsync("\\n");
          await writeAsync(JSON.stringify({ type: "turn.started" }) + "\\n");
          await writeAsync(JSON.stringify({ type: "item.agent_message.delta", item_id: "i1", delta: "超长噪声后恢复正常" }) + "\\n");
          await writeAsync(JSON.stringify({ type: "turn.completed" }) + "\\n");
          process.stdout.end();
        });
        `,
      );

      const ends: TurnEnd[] = [];
      const progress: TurnProgressAdapterEvent[] = [];
      const adapter = new NativeTurnAdapter({
        id: "codex-native",
        dialect: codexDialect(join(home, "sessions")),
        cli: { ...codexCli, binary: async () => fakeBin },
        mcp: { command: process.execPath, args: [] },
        onTurnEnd: (e) => ends.push(e),
        onTurnProgress: (ev) => progress.push(ev),
        startTimeoutMs: 5000,
      });

      const session: Session = {
        id: "s_big",
        workspaceId: "default",
        provider: "codex",
        harness: "cli",
        host: "headless",
        nativeIdentity: "big-sess",
        displayName: "Big",
        alias: "big",
        communicationEnabled: true,
        adapterId: "codex-native",
        workdir,
        bindingEpoch: 1,
      };
      const delivery = { id: "d_big", conversationId: "room_1", submissionId: "run_big", channel: "headless_resume" } as Delivery;
      const result = await adapter.inject(session, { id: "m_big", conversationId: "room_1" } as Message, "hi", delivery);
      expect(result.ok).toBe(true);
      await waitFor(() => ends[0]);
      expect(ends[0]!.ok).toBe(true);
      const texts = progress
        .filter((e) => e.delta.kind === "text_delta")
        .map((e) => (e.delta.kind === "text_delta" ? e.delta.text : ""));
      expect(texts).toEqual(["超长噪声后恢复正常"]);
    },
  );

  it.skipIf(!posix)(
    "reports factual waiting_host -> running_silent for silent host without fabricating text or percentages",
    async () => {
      const home = makeTemp("keelbay-silent-home-");
      const workdir = makeTemp("keelbay-silent-work-");
      seedCodexRollout(home, "silent-sess", workdir);

      const fakeBin = makeExecutableScript(
        home,
        "fake-silent-codex.mjs",
        `
        process.stdin.resume();
        process.stdin.on("end", async () => {
          process.stdout.write(JSON.stringify({ type: "turn.started" }) + "\\n");
          await new Promise((r) => setTimeout(r, 40));
          process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
          process.exit(0);
        });
        `,
      );

      const ends: TurnEnd[] = [];
      const progress: TurnProgressAdapterEvent[] = [];
      const adapter = new NativeTurnAdapter({
        id: "codex-native",
        dialect: codexDialect(join(home, "sessions")),
        cli: { ...codexCli, binary: async () => fakeBin },
        mcp: { command: process.execPath, args: [] },
        onTurnEnd: (e) => ends.push(e),
        onTurnProgress: (ev) => progress.push(ev),
        startTimeoutMs: 5000,
      });

      const session: Session = {
        id: "s_silent",
        workspaceId: "default",
        provider: "codex",
        harness: "cli",
        host: "headless",
        nativeIdentity: "silent-sess",
        displayName: "Silent",
        alias: "silent",
        communicationEnabled: true,
        adapterId: "codex-native",
        workdir,
        bindingEpoch: 1,
      };
      const delivery = { id: "d_silent", conversationId: "room_1", submissionId: "run_silent", channel: "headless_resume" } as Delivery;
      const result = await adapter.inject(session, { id: "m_silent", conversationId: "room_1" } as Message, "work", delivery);
      expect(result.ok).toBe(true);
      await waitFor(() => ends[0]);
      expect(progress.some((p) => p.delta.kind === "text_delta")).toBe(false);
      const stages = progress
        .filter((p) => p.delta.kind === "stage")
        .map((p) => (p.delta.kind === "stage" ? p.delta.stage : ""));
      expect(stages).toEqual(["waiting_host", "running_silent"]);
    },
  );

  it.skipIf(!posix)(
    "ACP Attempt Fence drops 20 session/load historical updates, blocks agent_thought_chunk & raw args, tracks deliveryConfirmed, and decodes split UTF-8",
    async () => {
      const root = makeTemp("keelbay-acp-fence-");
      const home = join(root, "antigravity-cli");
      const workdir = join(root, "work");
      mkdirSync(workdir, { recursive: true });
      seedHome(home, "conv-fence", { workdir });

      const fakeAgy = makeExecutableScript(
        root,
        "fake-acp-fence.mjs",
        `
        import { appendFileSync } from "node:fs";
        import { createInterface } from "node:readline";
        import { join } from "node:path";

        const home = ${JSON.stringify(home)};
        const send = (obj) => {
          const buf = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n", "utf8");
          // Write in 1B/2B chunks to verify StringDecoder UTF-8 decoding in acp.ts too!
          for (let i = 0; i < buf.length; i += (i % 2 === 0 ? 1 : 2)) {
            process.stdout.write(buf.subarray(i, Math.min(buf.length, i + (i % 2 === 0 ? 1 : 2))));
          }
        };
        let sessionId = "";
        let transcriptPath = "";
        for await (const line of createInterface({ input: process.stdin })) {
          const frame = JSON.parse(line);
          if (frame.method === "initialize") {
            send({ id: frame.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
          } else if (frame.method === "session/load") {
            sessionId = frame.params.sessionId;
            transcriptPath = join(home, "brain", sessionId, ".system_generated/logs/transcript_full.jsonl");
            // Replay 20 historical messages during session/load — MUST be 100% dropped!
            for (let i = 0; i < 20; i += 1) {
              send({
                method: "session/update",
                params: {
                  sessionId,
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "HIST_OLD_MSG_" + i },
                  },
                },
              });
            }
            send({ id: frame.id, result: { sessionId, models: { currentModelId: "default", availableModels: [{ modelId: "default" }] } } });
          } else if (frame.method === "session/prompt") {
            const promptText = frame.params.prompt[0].text;
            // 1) Before transcript confirms input -> deliveryConfirmed MUST be false!
            send({
              method: "session/update",
              params: {
                sessionId,
                update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "SECRET_PRIVATE_THOUGHT" } },
              },
            });
            send({
              method: "session/update",
              params: {
                sessionId,
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "确认前预览" } },
              },
            });
            send({
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc1",
                  title: "MCP Tool keelbay_room: {secret: 123}",
                  rawInput: { ServerName: "keelbay", ToolName: "keelbay_room", Arguments: { secret: "SUPER_SECRET_ARG" } },
                },
              },
            });
            // B1-CX-03: status-only update for tc1 (omits ToolName & kind) MUST NOT synthesize "tool"
            send({
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "tc1",
                  status: "completed",
                },
              },
            });
            // B1-CX-03: free-text title ONLY (no ToolName / kind) MUST NEVER leak file path from title!
            send({
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc_title_only",
                  title: "Read /example/SYNTHETIC_INPUT.csv",
                },
              },
            });
            // B1-CX-03: empty fields and legitimate spaced/Chinese structured tool names
            send({
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc_empty",
                  title: "   ",
                  kind: "",
                  rawInput: { ToolName: "   " },
                },
              },
            });
            send({
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc_spaced",
                  rawInput: { ToolName: "Search Docs 索引" },
                },
              },
            });
            send({
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "plan",
                  entries: [{ id: "p1", content: "核对边界", status: "in_progress" }],
                },
              },
            });
            await new Promise((r) => setTimeout(r, 80));
            // 2) Write USER_INPUT to transcript so confirm() verifies delivery!
            appendFileSync(
              transcriptPath,
              JSON.stringify({
                step_index: 2,
                created_at: new Date().toISOString(),
                type: "USER_INPUT",
                status: "DONE",
                content: "<USER_REQUEST>\\n" + promptText + "\\n</USER_REQUEST>",
              }) + "\\n",
            );
            await new Promise((r) => setTimeout(r, 220));
            // 3) After transcript confirms -> deliveryConfirmed MUST be true!
            send({
              method: "session/update",
              params: {
                sessionId,
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "·确认后中文🚀" } },
              },
            });
            send({ id: frame.id, result: { stopReason: "end_turn" } });
          }
        }
        `,
      );

      const ends: TurnEnd[] = [];
      const progress: TurnProgressAdapterEvent[] = [];
      const adapter = new NativeTurnAdapter({
        id: "antigravity-native",
        dialect: antigravityDialect(home),
        cli: { ...antigravityCli, binary: async () => fakeAgy },
        mcp: { command: process.execPath, args: [] },
        onTurnEnd: (e) => ends.push(e),
        onTurnProgress: (ev) => progress.push(ev),
        startTimeoutMs: 5000,
        recentWriteMs: 0,
      });

      const session: Session = {
        id: "s_acp_fence",
        workspaceId: "default",
        provider: "antigravity",
        harness: "cli",
        host: "terminal",
        nativeIdentity: "conv-fence",
        displayName: "ACP",
        alias: "acp",
        communicationEnabled: true,
        adapterId: "antigravity-native",
        workdir,
        bindingEpoch: 1,
        nativeResume: { enabled: true, revision: 1 },
      };
      const delivery = { id: "d_acp", conversationId: "room_1", submissionId: "run_acp", channel: "headless_resume" } as Delivery;
      const res = await adapter.inject(
        session,
        { id: "m_acp", conversationId: "room_1" } as Message,
        "Run strict fence test",
        delivery,
        () => true,
        () => ["keelbay_room"],
      );
      expect(res.ok).toBe(true);
      await waitFor(() => ends[0]);
      expect(ends[0]!.ok).toBe(true);

      const serialized = JSON.stringify(progress);
      // 0 of 20 historical messages leaked
      expect(serialized).not.toContain("HIST_OLD_MSG_");
      // 0 private thought chunks leaked
      expect(serialized).not.toContain("SECRET_PRIVATE_THOUGHT");
      // 0 raw tool arguments or free-text title file paths leaked
      expect(serialized).not.toContain("SUPER_SECRET_ARG");
      expect(serialized).not.toContain("SYNTHETIC_INPUT.csv");
      expect(serialized).not.toContain("/example/");
      // 0 UTF-8 replacement chars
      expect(serialized).not.toContain("\uFFFD");

      const textEvents = progress.filter((e) => e.delta.kind === "text_delta");
      expect(textEvents.map((e) => (e.delta.kind === "text_delta" ? e.delta.text : ""))).toEqual([
        "确认前预览",
        "·确认后中文🚀",
      ]);
      // First chunk arrived BEFORE transcript confirm -> deliveryConfirmed === false; second -> true!
      expect(textEvents[0]!.deliveryConfirmed).toBe(false);
      expect(textEvents[1]!.deliveryConfirmed).toBe(true);
      expect(progress.some((e) => e.delta.kind === "delivery_confirmed" && e.deliveryConfirmed)).toBe(true);

      const toolEvs = progress.filter((e) => e.delta.kind === "tool").map((e) => e.delta);
      expect(toolEvs).toEqual([
        { kind: "tool", tool: { id: "tc1", name: "keelbay_room", status: "running" } },
        // Status-only update omits name so hub preserves "keelbay_room"
        { kind: "tool", tool: { id: "tc1", status: "completed" } },
        // Title-only event omits name (never projects free-text title path)
        { kind: "tool", tool: { id: "tc_title_only", status: "running" } },
        // Empty fields omit name cleanly
        { kind: "tool", tool: { id: "tc_empty", status: "running" } },
        // Legitimate spaced + Chinese structured tool name preserved verbatim
        { kind: "tool", tool: { id: "tc_spaced", name: "Search Docs 索引", status: "running" } },
      ]);

      const planEv = progress.find((e) => e.delta.kind === "host_plan");
      expect(planEv?.delta).toEqual({
        kind: "host_plan",
        items: [{ id: "p1", title: "核对边界", status: "in_progress" }],
        ephemeral: true,
      });
    },
  );

  it.skipIf(!posix)(
    "ACP emits uncertain_delivery progress event immediately when transcript changes unexpectedly during delivery",
    async () => {
      const root = makeTemp("keelbay-acp-uncertain-");
      const home = join(root, "antigravity-cli");
      const workdir = join(root, "work");
      mkdirSync(workdir, { recursive: true });
      seedHome(home, "conv-unc", { workdir });

      const fakeAgy = makeExecutableScript(
        root,
        "fake-acp-uncertain.mjs",
        `
        import { appendFileSync } from "node:fs";
        import { createInterface } from "node:readline";
        import { join } from "node:path";
        const home = ${JSON.stringify(home)};
        const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
        let sessionId = "";
        let transcriptPath = "";
        for await (const line of createInterface({ input: process.stdin })) {
          const frame = JSON.parse(line);
          if (frame.method === "initialize") {
            send({ id: frame.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
          } else if (frame.method === "session/load") {
            sessionId = frame.params.sessionId;
            transcriptPath = join(home, "brain", sessionId, ".system_generated/logs/transcript_full.jsonl");
            send({ id: frame.id, result: { sessionId, models: { currentModelId: "default", availableModels: [{ modelId: "default" }] } } });
          } else if (frame.method === "session/prompt") {
            // Write mismatched foreign input to trigger acp.ts:124-127 uncertain path!
            appendFileSync(
              transcriptPath,
              JSON.stringify({
                step_index: 2,
                created_at: new Date().toISOString(),
                type: "USER_INPUT",
                status: "DONE",
                content: "<USER_REQUEST>\\nFOREIGN_DIFFERENT_PROMPT\\n</USER_REQUEST>",
              }) + "\\n",
            );
          } else if (frame.method === "session/cancel") {
            send({ id: 3, result: { stopReason: "cancelled" } });
          }
        }
        `,
      );

      const ends: TurnEnd[] = [];
      const progress: TurnProgressAdapterEvent[] = [];
      const adapter = new NativeTurnAdapter({
        id: "antigravity-native",
        dialect: antigravityDialect(home),
        cli: { ...antigravityCli, binary: async () => fakeAgy },
        mcp: { command: process.execPath, args: [] },
        onTurnEnd: (e) => ends.push(e),
        onTurnProgress: (ev) => progress.push(ev),
        startTimeoutMs: 5000,
        recentWriteMs: 0,
      });

      const session: Session = {
        id: "s_acp_unc",
        workspaceId: "default",
        provider: "antigravity",
        harness: "cli",
        host: "terminal",
        nativeIdentity: "conv-unc",
        displayName: "ACP-Unc",
        alias: "acp-unc",
        communicationEnabled: true,
        adapterId: "antigravity-native",
        workdir,
        bindingEpoch: 1,
        nativeResume: { enabled: true, revision: 1 },
      };
      const delivery = { id: "d_unc", conversationId: "room_1", submissionId: "run_unc", channel: "headless_resume" } as Delivery;
      const res = await adapter.inject(
        session,
        { id: "m_unc", conversationId: "room_1" } as Message,
        "Expected prompt text",
        delivery,
        () => true,
        () => ["keelbay_room"],
      );
      expect(res).toMatchObject({ ok: false, uncertain: true });
      await waitFor(() => ends[0]);
      expect(progress.some((e) => e.delta.kind === "uncertain_delivery")).toBe(true);
    },
  );
});
