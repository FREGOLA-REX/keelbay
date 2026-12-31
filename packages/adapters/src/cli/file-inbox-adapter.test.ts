import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryBus, type Delivery, type Message, type Session } from "@keelbay/core";
import { afterEach, describe, expect, it } from "vitest";
import { FileInboxAdapter } from "./file-inbox-adapter.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("FileInboxAdapter", () => {
  function fixture() {
    const dir = mkdtempSync(join(tmpdir(), "keelbay-publish-"));
    dirs.push(dir);
    const session = { id: "s", provider: "terminal", nativeIdentity: "local", bindingEpoch: 2 } as Session;
    const message = { id: "msg_frozen", traceId: "trace", revision: 3, createdAt: new Date().toISOString() } as Message;
    const delivery = {
      id: "d",
      messageId: message.id,
      messageRevision: 3,
      recipientSessionId: session.id,
      bindingEpoch: 2,
      submissionId: "operation",
    } as Delivery;
    const adapter = new FileInboxAdapter(dir);
    const send = (allowed?: () => boolean) => adapter.inject(session, message, "original", delivery, allowed);
    return { adapter, dir, session, send };
  }

  it("checks authorization again with both files staged and exposes neither after revocation", async () => {
    const { adapter, dir, session, send } = fixture();
    let staged = false;
    const result = await send(() => {
      staged = readdirSync(dir).some((name) => name.endsWith(".body"));
      if (staged) expect(readdirSync(adapter.inboxDir(session))).toEqual([]);
      return !staged;
    });
    expect(staged).toBe(true);
    expect(result).toMatchObject({ ok: false, rejectedBeforeStart: true, hold: "permission_changed" });
    expect(readdirSync(dir)).toEqual(["terminal"]);
    expect(readdirSync(adapter.inboxDir(session))).toEqual([]);
  });

  it("publishes without replacing or recreating either half of an existing pair", async () => {
    const { send, dir } = fixture();
    const result = await send();
    if (!result.ok) throw Error("missing publication");
    const path = result.nativeMessageId!;
    const meta = path.slice(0, -4) + ".json";
    const json = readFileSync(meta);
    await expect(send()).rejects.toThrow("inbox_target_exists");
    expect(readFileSync(path, "utf8")).toBe("original");
    unlinkSync(path);
    await expect(send()).rejects.toMatchObject({ code: "EEXIST" });
    expect(readFileSync(meta)).toEqual(json);
    expect(readdirSync(dir)).toEqual(["terminal"]);
    expect(() => readFileSync(path)).toThrow();
  });

  it("does not create a session directory through a redirected provider", async () => {
    const { dir, send } = fixture();
    const outside = mkdtempSync(join(tmpdir(), "keelbay-other-"));
    dirs.push(outside);
    symlinkSync(outside, join(dir, "terminal"), "dir");
    expect(await send()).toMatchObject({ ok: false, rejectedBeforeStart: true });
    expect(readdirSync(outside)).toEqual([]);
  });

  it("writes compiled query into per-session inbox via Bus", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keelbay-inbox-"));
    dirs.push(dir);
    const adapter = new FileInboxAdapter(dir);
    const bus = new MemoryBus({
      inject: async ({ session, message, compiledQuery }) => {
        const result = await adapter.inject(session, message, compiledQuery);
        if (!result.ok) return result;
        return { ok: true, nativeMessageId: result.nativeMessageId };
      },
    });

    bus.registerSession({
      session: {
        id: "s_codex",
        provider: "codex",
        harness: "cli",
        host: "terminal",
        nativeIdentity: "pid-100",
        displayName: "Codex",
        alias: "codex",
        communicationEnabled: true,
      },
      participantId: "p_codex",
    });
    bus.createRoom({
      id: "room1",
      title: "Dev",
      createdBy: "user",
      wakeMode: "coordinator",
      coordinatorParticipantId: "p_codex",
    });
    await bus.joinRoom({ conversationId: "room1", participantId: "p_codex" });
    const sent = await bus.send({
      conversationId: "room1",
      senderId: "user",
      target: { kind: "room", id: "room1" },
      text: "deliver via file inbox",
      idempotencyKey: "file-1",
      source: "user",
    });

    expect(sent.deliveries[0]?.state).toBe("submitted");
    const nativePath = (await bus.getReceipts(sent.deliveries[0]!.id))[0]?.nativeMessageId;
    expect(nativePath).toBeTruthy();
    const body = readFileSync(nativePath!, "utf8");
    expect(body).toContain("deliver via file inbox");
    expect(body).toContain("[Original message ·");
    expect(body).toMatch(/To: Codex ·/);

    const delivery = bus.deliveries.find((d) => d.id === sent.deliveries[0]!.id)!;
    const session = bus.sessions.get("s_codex")!;
    const message = bus.messages.find((m) => m.id === delivery.messageId)!;
    expect(await adapter.verify(session, message, delivery.compiledContextHash!)).toEqual({
      status: "present",
      proof: "written",
      nativeMessageId: nativePath,
    });
    expect(await adapter.verify(session, message, "#deadbeef")).toMatchObject({ status: "unknown" });
    expect(await adapter.verify({ ...session, nativeIdentity: "pid-never" }, message, "x")).toMatchObject({
      status: "unknown",
    });
  });
});
