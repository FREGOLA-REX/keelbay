import type { Delivery, Message, Session } from "@keelbay/core";
import type { TurnEnd } from "./native-turn-adapter.js";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { seedHome } from "./fixtures/antigravity-session.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NativeTurnAdapter } from "./native-turn-adapter.js";
import { antigravityCli } from "./clis.js";
import { antigravityDialect, unwrapAntigravityUserText } from "./transcripts.js";

const FAKE = fileURLToPath(new URL("./fixtures/fake-agy.mjs", import.meta.url));

describe("antigravity dialect", () => {
  it("unwraps USER_REQUEST envelopes", () => {
    expect(unwrapAntigravityUserText("<USER_REQUEST>\nPing\n</USER_REQUEST>\n<meta>")).toBe("Ping");
  });

  it("discovers top-level conversations and skips nested agents", async () => {
    const home = mkdtempSync(join(tmpdir(), "agy-dialect-"));
    seedHome(home, "top-level", { title: "Top" });
    seedHome(home, "nested-child", { title: "Nested", nesting: 1 });
    const dialect = antigravityDialect(home);
    const recent = await dialect.recent(10);
    expect(recent.some((p) => p.includes("top-level"))).toBe(true);
    expect(recent.some((p) => p.includes("nested-child"))).toBe(false);
    const info = await dialect.describe(recent.find((p) => p.includes("top-level"))!);
    expect(info).toMatchObject({
      nativeSessionId: "top-level",
      title: "Top",
      workdir: "/tmp/agy-work",
      host: "app",
    });
    const observations = dialect.parse(
      {
        step_index: 7,
        type: "USER_INPUT",
        created_at: "2026-11-23T02:00:00Z",
        content: "<USER_REQUEST>\nDelivered?\n</USER_REQUEST>",
      },
      0,
    );
    expect(observations).toEqual([
      { nativeEventId: "7", nativeTime: "2026-11-23T02:00:00Z", kind: "input", text: "Delivered?" },
    ]);
  });
});

describe("Antigravity trusted binding", () => {
  it.each(["{invalid", '{"mcpServers":{"keelbay":{"command":"user-owned"}}}', '{"mcpServers":{}}'])(
    "keeps discovery but cannot write a shared configuration or launch a turn (%s)",
    async (raw) => {
      const home = mkdtempSync(join(tmpdir(), "agy-turn-"));
      try {
        const workdir = join(home, "work");
        mkdirSync(join(workdir, ".agents"), { recursive: true });
        const path = join(workdir, ".agents", "mcp_config.json");
        writeFileSync(path, raw);
        seedHome(home, "conv-1", { workdir });
        const adapter = new NativeTurnAdapter({
          id: "antigravity-native",
          dialect: antigravityDialect(home),
          cli: { ...antigravityCli, binary: async () => FAKE },
          mcp: { command: process.execPath, args: [] },
          onTurnEnd: () => expect.fail("No child expected"),
        });
        expect(adapter.capabilities).toMatchObject({ read: true, write: false, channels: [] });
        const session = {
          id: "s_agy",
          provider: "antigravity",
          nativeIdentity: "conv-1",
          workdir,
        } as import("@keelbay/core").Session;
        expect(await adapter.readiness(session)).toMatchObject({ ready: false, reason: "readonly" });
        const attempts = ["A", "B"].map((id) =>
          adapter.inject({ ...session, id }, { id: "m1" } as import("@keelbay/core").Message, "wake"),
        );
        expect(readFileSync(path, "utf8")).toBe(raw);
        writeFileSync(path, "user-edited");
        for (const result of await Promise.all(attempts))
          expect(result).toMatchObject({ ok: false, hold: "readonly", rejectedBeforeStart: true });
        expect(readFileSync(path, "utf8")).toBe("user-edited");
        expect((await adapter.readNative(session, 0)).observations.map((o) => o.text)).toEqual([
          "Hello from fixture",
          "Hi there",
        ]);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );
});

describe.skipIf(!["darwin", "linux"].includes(process.platform))("Antigravity ACP", () => {
  let root: string;
  afterEach(() => {
    vi.unstubAllEnvs();
    if (root) rmSync(root, { recursive: true, force: true });
  });
  function fixture(mode: string, model?: string) {
    root = mkdtempSync(join(tmpdir(), "keelbay-acp-"));
    const home = join(root, "antigravity-cli"),
      workdir = join(root, "workspace");
    mkdirSync(join(workdir, ".agents"), { recursive: true });
    const config = join(workdir, ".agents", "mcp_config.json");
    writeFileSync(config, "owner file");
    const dialect = antigravityDialect(home),
      ends: TurnEnd[] = [];
    seedHome(home, "native", { workdir });
    vi.stubEnv("FAKE_AGY_HOME", home);
    vi.stubEnv("FAKE_AGY_MODE", mode);
    const adapter = new NativeTurnAdapter({
      id: "antigravity-native",
      dialect,
      cli: { ...antigravityCli, model, binary: async () => FAKE },
      mcp: { command: "node", args: ["mcp.mjs"] },
      onTurnEnd: (e) => ends.push(e),
      startTimeoutMs: mode === "silent" ? 450 : 3000,
      recentWriteMs: 0,
    });
    const session = {
      id: "s_agy",
      adapterId: adapter.id,
      provider: "antigravity",
      host: "terminal",
      nativeIdentity: "native",
      workdir,
      bindingEpoch: 1,
      nativeResume: { enabled: true, revision: 1 },
    } as Session;
    const msg = { id: "msg_input" } as Message,
      query = "[Original message · v1 · msg_input]\n核对 792 分";
    const post = (guard = () => true, tools = ["keelbay_room"]) =>
      adapter.inject(
        session,
        msg,
        query,
        { submissionId: "run1", channel: "headless_resume" } as Delivery,
        guard,
        () => tools,
      );
    const events = () =>
      readFileSync(join(home, "events"), "utf8")
        .trim()
        .split("\n")
        .map((s) => JSON.parse(s));
    const ended = () => expect.poll(() => ends.length, { timeout: 4000 }).toBe(1);
    return { session, adapter, home, config, post, events, ends, ended, query, msg };
  }
  it("selects an explicitly requested ACP model on the connection that sends the prompt", async () => {
    const { post, events, ended, ends } = fixture("ok", "selected");
    expect(await post()).toMatchObject({ ok: true });
    await ended();
    expect(events().map(e => e.event)).toEqual(["launch", "load", "select", "prompt", "permission"]);
    expect(events()[2]).toMatchObject({ sessionId: "native", modelId: "selected" });
    expect(ends[0].ok).toBe(true);
  });

  it.each([["ok", "missing"], ["decline-model", "selected"]])(
    "never falls back to another model on %s / %s", async (mode, model) => {
      const { post, events, ends } = fixture(mode, model);
      expect(await post()).toMatchObject({ ok: false, rejectedBeforeStart: true });
      expect(events().some(e => e.event === "prompt")).toBe(false);
      expect(ends).toHaveLength(0);
    },
  );

  it("rechecks access after model selection, before any native input", async () => {
    const { post, events, ends } = fixture("delay-model", "selected");
    let allowed = true;
    const pending = post(() => allowed);
    await expect.poll(() => {
      try { return events().some(e => e.event === "select"); } catch { return false; }
    }, { interval: 10 }).toBe(true);
    allowed = false;
    expect(await pending).toMatchObject({ ok: false, hold: "permission_changed", rejectedBeforeStart: true });
    expect(events().some(e => e.event === "prompt")).toBe(false);
    expect(ends).toHaveLength(0);
  });

  it("keeps the current owner's config, confirms exact input and grants a single named call", async () => {
    const { post, ends, ended, events, config, adapter, session, query, msg } = fixture("config");
    expect(await adapter.verifiedResume(session)).toBe(true);
    expect(await adapter.verifiedResume({ ...session, host: "app" })).toBe(false);
    expect(await adapter.verifiedResume({ ...session, workdir: root })).toBe(false);
    expect(await post()).toMatchObject({ ok: true, nativeMessageId: "2" });
    await ended();
    expect(ends[0]).toMatchObject({ ok: true, turnRunId: "run1" });
    expect(readFileSync(config, "utf8")).toBe("owner changed it");
    const [launch, load, prompt, approval] = events();
    expect(launch.args).toContain("--sandbox");
    expect(launch.args).not.toContain("--dangerously-skip-permissions");
    expect(load.mcpServers).toEqual([
      { name: "keelbay", command: "node", args: ["mcp.mjs", "--session", "s_agy", "--turn", "run1"], env: [] },
    ]);
    expect(prompt.text).toBe(query);
    expect(approval.optionId).toBe("once");
    expect(await adapter.verify(session, msg, "", query)).toMatchObject({
      status: "present",
      proof: "native_confirmed",
    });
    expect(await adapter.verify(session, msg, "", query + "x")).toMatchObject({ status: "unknown" });
  });
  it.each(["wrong", "unavailable", "unsupported", "race", "silent"])("holds before sending on %s", async (mode) => {
    const { post, ends, events, adapter, session } = fixture(mode);
    expect(await post()).toMatchObject({ ok: false, rejectedBeforeStart: true });
    expect(events().some((x) => x.event === "prompt")).toBe(false);
    expect(ends).toEqual([]);
    expect(adapter.isRunning(session.id)).toBe(false);
  });
  it("requires a live MCP handshake, even on successful load", async () => {
    const { post, events } = fixture("ok");
    expect(await post(() => true, [])).toMatchObject({
      ok: false,
      hold: "native_unavailable",
      rejectedBeforeStart: true,
    });
    expect(events().some((x) => x.event === "prompt")).toBe(false);
  });
  it("rechecks scope after asynchronous load while retaining the workdir lease", async () => {
    const { post, events, adapter, session } = fixture("delay");
    let checks = 0;
    const pending = post(() => ++checks === 1);
    await expect.poll(() => adapter.isRunning(session.id)).toBe(true);
    expect(await post()).toMatchObject({ ok: false, hold: "busy" });
    expect(await adapter.readiness({ ...session, id: "another" })).toMatchObject({
      ready: false,
      reason: "workdir_busy",
    });
    expect(await pending).toMatchObject({ ok: false, rejectedBeforeStart: true, hold: "permission_changed" });
    expect(events().some((x) => x.event === "prompt")).toBe(false);
  });
  it.each(["spoof", "mismatch", "bad", "changed", "persistent"])(
    "refuses %s permission and leaves the delivery receipt intact",
    async (mode) => {
      const { post, events, ends, ended } = fixture(mode);
      expect(await post()).toMatchObject({ ok: true });
      await ended();
      expect(events().find((x) => x.event === "permission")?.outcome).toBe("cancelled");
      expect(ends[0].ok).toBe(false);
    },
  );
  it.each(["crash", "foreign"])("never infers absence after prompt on %s", async (mode) => {
    const { post, events, ends, ended, adapter, session, msg, query } = fixture(mode);
    expect(await post()).toMatchObject({ ok: false, uncertain: true });
    await ended();
    expect(ends[0].ok).toBe(false);
    if (mode === "crash") {
      expect(ends[0].error).toContain("connection failed");
      expect(ends[0].error).not.toMatch(/private-prompt|disk full/);
    }
    expect(await adapter.verify(session, msg, "", query)).toMatchObject({ status: "unknown" });
    expect(events().filter((x) => x.event === "prompt")).toHaveLength(1);
  });
  it("keeps native confirmation when the host dies after persisting the input", async () => {
    const { post, ends, ended } = fixture("lost");
    expect(await post()).toMatchObject({ ok: true });
    await ended();
    expect(ends[0].ok).toBe(false);
  });
  it("cancels the actual running session and releases the writer", async () => {
    const { post, events, ends, ended, adapter, session } = fixture("wait");
    expect(await post()).toMatchObject({ ok: true, running: true });
    expect(adapter.interrupt(session.id)).toBe(true);
    await ended();
    expect(events().at(-1)).toMatchObject({ event: "cancel", sessionId: "native" });
    expect(ends[0].ok).toBe(false);
    expect(adapter.isRunning(session.id)).toBe(false);
    expect(adapter.interrupt(session.id)).toBe(false);
  });
  it("ignores intermediate planner steps so that the actual final response still belongs to the input", () => {
    const dialect = antigravityDialect();
    const step = { type: "PLANNER_RESPONSE", step_index: 2, status: "DONE", tool_calls: [{ name: "call_mcp_tool" }] };
    expect(dialect.parse(step, 10)).toEqual([]);
    expect(dialect.turnOf(step)).toBe("open");
    expect(dialect.parse({ ...step, status: "CANCELED" }, 20)[0]?.kind).toBe("turn_failed");
    expect(dialect.parse({ ...step, tool_calls: [], content: "net 12.34" }, 30)[0]).toMatchObject({
      kind: "output",
      text: "net 12.34",
    });
  });
});

it("records an empty user envelope without importing metadata or turning a file into text", () => {
  const dialect = antigravityDialect([]);
  for (const content of ["<USER_REQUEST>\n</USER_REQUEST>\n<metadata>", [{ image: "private" }]])
    expect(dialect.parse({ type: "USER_INPUT", content }, 7)).toEqual([
      { nativeEventId: "L7", nativeTime: "", kind: "input", text: "" },
    ]);
});
