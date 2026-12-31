import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { artifactReceipt } from "./client.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { type Client } from "@modelcontextprotocol/sdk/client/index.js";
import { describe, expect, it, vi } from "vitest";
import { type Json, launcherPath, stdioFixture } from "../test/stdio.js";

describe("MCP communication and tool visibility", () => {
  const { connect, call, post, snapshot, runtime } = stdioFixture();

  it("advertises communication, context and assigned work, without delegation rights", async () => {
    const client = await connect(["--session", "s_lead"]);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "keelbay_artifact_get",
      "keelbay_artifact_put",
      "keelbay_aside_ask",
      "keelbay_audit_projection",
      "keelbay_handoff",
      "keelbay_handoff_brief",
      "keelbay_handoff_update",
      "keelbay_handoffs",
      "keelbay_inbox",
      "keelbay_read",
      "keelbay_room",
      "keelbay_search",
      "keelbay_send",
      "keelbay_status",
      "keelbay_trace_resolve",
      "keelbay_unified_search",
      "keelbay_work_episodes",
      "keelbay_work_get",
      "keelbay_work_list",
      "keelbay_work_open",
      "keelbay_work_submit",
    ]);
    expect(tools.find(t=>t.name==="keelbay_work_list")?.inputSchema.required).toContain("roomId");
    expect(tools.find(t=>t.name==="keelbay_handoffs")?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find(t=>t.name==="keelbay_handoff_update")?.annotations?.readOnlyHint).toBe(false);
    for (const tool of tools) expect((tool.description ?? "").length).toBeGreaterThan(80);
    // Headless turns run with approval "never": a tool not declared read-only or non-destructive is refused.
    for (const tool of tools) {
      const a = tool.annotations ?? {};
      expect(a.readOnlyHint === true || a.destructiveHint === false, tool.name).toBe(true);
    }
    expect(client.getInstructions()).toContain("keelbay_inbox");
    expect(client.getInstructions()).toContain("includeRoom=true");
    expect((await call(client, "keelbay_room")).text).toContain("includeRoom=true");
    expect(client.getInstructions()).not.toContain("keelbay_work_releases");
    expect(tools.find((t) => t.name === "keelbay_send")!.inputSchema.required).toEqual(["text"]);
  });

  it("keeps an existing stdio session in step with learning and room grants without waking any member", async () => {
    const lead = await connect(["--session", "s_lead"]);
    const peer = await connect(["--session", "s_builder"]);
    const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name);
    const before = await names(lead);
    const changes: number[] = [],
      others: number[] = [];
    lead.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      changes.push(1);
    });
    peer.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      others.push(1);
    });
    const deliveries = (await snapshot()).deliveries.length;
    const configure = (expectedRevision: number, enabled: string[]) =>
      post("/api/tools/keelbay_learning_configure", {
        expectedRevision,
        enabled,
        dailySteps: 3,
        idleSeconds: 1,
        paused: false,
      });
    const grant = (delegate: boolean, accept = false) =>
      post("/api/access/work", {
        expectedRevision: runtime().modules.roomRevision("room_dev"),
        roomId: "room_dev",
        sessionId: "s_lead",
        delegate,
        auto: false,
        accept,
      });
    expect(before).not.toContain("keelbay_memory_search");
    try {
      await configure(0, ["memory"]);
      expect(await names(lead)).toContain("keelbay_memory_search");
      const query = { roomId: "room_dev", query: "fees" };
      expect((await call(peer, "keelbay_memory_search", query)).isError).toBe(false);
      await vi.waitFor(() => expect(changes.length).toBe(1));
      await vi.waitFor(() => expect(others.length).toBe(1));
      await grant(true);
      await vi.waitFor(() => expect(changes.length).toBe(2));
      const delegated = await names(lead);
      expect(delegated).toContain("keelbay_plan_set");
      expect(delegated).not.toContain("keelbay_work_accept");
      expect(await names(peer)).not.toContain("keelbay_plan_set");
      await grant(true, true);
      await vi.waitFor(() => expect(changes.length).toBe(3));
      expect(await names(lead)).toContain("keelbay_work_accept");
      await grant(false);
      expect(await names(lead)).not.toContain("keelbay_work_start");
      await vi.waitFor(() => expect(changes.length).toBe(4));
      expect(others).toHaveLength(1);
      await configure(1, ["memory"]);
      await configure(2, []);
      await vi.waitFor(() => expect(changes.length).toBe(5));
      await vi.waitFor(() => expect(others.length).toBe(2));
      expect((await call(lead, "keelbay_memory_search", query)).isError).toBe(true);
      expect(await names(lead)).toEqual(before);
      expect(await names(peer)).not.toContain("keelbay_memory_search");
      expect((await snapshot()).deliveries).toHaveLength(deliveries);
    } finally {
      const { policy } = await post("/api/tools/keelbay_learning_overview");
      if (policy.enabled.length) await configure(policy.revision, []);
      await grant(false);
    }
  }, 15000);

  it("keelbay_room tells the agent who it is, who it can @, and how waking works", async () => {
    const lead = await connect(["--session", "s_lead"]);
    const room = await call(lead, "keelbay_room");
    expect(room.isError).toBe(false);
    expect(room.text).toContain("you are @lead");
    expect(room.text).toContain("you receive these messages first");
    expect(room.text).toContain("You cannot delegate or accept work in this room.");
    expect(room.text).toContain("@builder");
    expect(room.text).toContain("@reviewer");
    expect(room.text).toContain("collaboration.md");

    const builder = await connect(["--session", "s_builder"]);
    expect((await call(builder, "keelbay_room")).text).toContain("messages from the user reach lead first");
  });

  it("full loop: user → lead reads (ack) → lead @builder (queued, busy) → builder idle → reads → replies on one trace", async () => {
    const lead = await connect(["--session", "s_lead"]);
    const builder = await connect(["--session", "s_builder"]);
    expect((await call(lead, "keelbay_inbox")).text).toContain("Inbox is empty");

    const user = await post("/api/conversations/room_dev/send", {
      text: "请统筹：核对适配器契约",
      idempotencyKey: "mcp_user_1",
    });
    expect(user.deliveries[0].state).toBe("submitted");

    // submitted ≠ read: the native inbox has it, but no agent_ack yet
    let snap = await snapshot();
    const proofs = (deliveryId: string) =>
      snap.receipts.filter((r: Json) => r.deliveryId === deliveryId).map((r: Json) => r.proofLevel);
    expect(proofs(user.deliveries[0].id)).toEqual(["written"]);

    const read = await call(lead, "keelbay_inbox");
    expect(read.isError).toBe(false);
    expect(read.text).toContain("from you (the user)");
    expect(read.text).toContain("请统筹：核对适配器契约");
    expect(read.text).toContain("[Room collaboration.md");
    expect(read.text).toContain(`messageId: ${user.message.id}`);
    expect(read.text).toContain("plain language in text");

    snap = await snapshot();
    expect(proofs(user.deliveries[0].id)).toEqual(["written", "agent_ack"]);
    expect(
      snap.events.some((e: Json) => e.eventType === "DeliveryAcknowledged" && e.entityId === user.deliveries[0].id),
    ).toBe(true);
    expect((await call(lead, "keelbay_inbox")).text).toContain("Inbox is empty");
    // reading must not change busy/idle — that is the host's signal
    expect(snap.runtimes.s_lead.execution).toBe("idle");

    // Lead routes to builder while builder is mid-turn → queued as busy
    expect((await call(builder, "keelbay_status", { state: "running" })).isError).toBe(false);
    const routed = await call(lead, "keelbay_send", {
      text: "@builder 请核对 native session 绑定",
      replyToMessageId: user.message.id,
    });
    expect(routed.isError).toBe(false);
    expect(routed.text).toContain(`on ${user.message.traceId}`);
    expect(routed.text).toContain("s_builder: queued (busy)");
    expect((await call(builder, "keelbay_inbox")).text).toContain("Inbox is empty");

    // Builder reports idle → the queued message is flushed in
    const idle = await call(builder, "keelbay_status", { state: "idle" });
    expect(idle.text).toContain("1 queued message(s) were just delivered");
    const builderRead = await call(builder, "keelbay_inbox");
    expect(builderRead.text).toContain("from lead");
    expect(builderRead.text).toContain("请核对 native session 绑定");
    expect(builderRead.text).toContain("[Execution policy]");

    const toolMessageId = /messageId: (\S+)/.exec(builderRead.text)![1]!;
    const answer = { text: "核对记录，无需继续", replyToMessageId: toolMessageId, idempotencyKey: "final-user-reply" };
    const ambiguous = await call(builder, "keelbay_send", answer);
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.text).toContain("notify_required");
    expect(ambiguous.text).toContain("notify=false");
    expect((await call(lead, "keelbay_inbox")).text).toContain("Inbox is empty");
    const reply = await call(builder, "keelbay_send", {
      text: "@lead 契约已核对，见产物",
      replyToMessageId: toolMessageId,
    });
    expect(reply.text).toContain(`on ${user.message.traceId}`);
    expect(reply.text).toContain("s_lead: submitted");

    // The whole causal chain is on one trace, each message pointing at its parent.
    snap = await snapshot();
    const chain = snap.messages.filter((m: Json) => m.traceId === user.message.traceId);
    expect(chain).toHaveLength(3);
    expect(chain.map((m: Json) => m.causalParentIds[0] ?? null)).toEqual([null, user.message.id, toolMessageId]);
    expect(snap.conversations.find((c: Json) => c.id === "room_dev").state.rounds).toBe(2);
    expect((await call(lead, "keelbay_inbox")).text).toContain("契约已核对");
  });

  it("rejects bad aliases, unknown replies and oversized input with actionable messages", async () => {
    const lead = await connect(["--session", "s_lead"]);
    const before = await snapshot();
    const wrongField = await call(lead, "keelbay_send", { body: "@builder do not send", notify: false });
    expect(wrongField.isError).toBe(true);
    expect(wrongField.text).toContain("text");
    const after = await snapshot();
    expect(after.messages).toEqual(before.messages);
    expect(after.deliveries).toEqual(before.deliveries);
    const badAlias = await call(lead, "keelbay_send", { text: "hi", to: ["ghost"] });
    expect(badAlias.isError).toBe(true);
    expect(badAlias.text).toContain("unknown or non-member alias: ghost");
    expect(badAlias.text).toContain("builder");
    const badReply = await call(lead, "keelbay_send", { text: "hi", replyToMessageId: "msg_nope" });
    expect(badReply.isError).toBe(true);
    expect(badReply.text).toContain("message not found");
    expect((await call(lead, "keelbay_send", { text: "x".repeat(20001) })).isError).toBe(true);
    expect((await call(lead, "keelbay_send", { text: "" })).isError).toBe(true);
  });

  it("a session that left the room can no longer send, and sees it is in no room", async () => {
    const reviewer = await connect(["--session", "s_reviewer"]);
    await post("/api/rooms/room_dev/members/p_reviewer/leave");
    const sent = await call(reviewer, "keelbay_send", { text: "still here?" });
    expect(sent.isError).toBe(true);
    expect(sent.text).toContain("not in any room");
    expect((await call(reviewer, "keelbay_room")).text).toContain("not in any room");
    await post("/api/rooms/room_dev/members", { participantId: "p_reviewer" });
  });

  it("exposes one typed receipt for a new file, preserving the same ID in text and downstream use", async () => {
    const client = await connect(["--session", "s_builder"]);
    const { tools } = await client.listTools();
    expect(tools.find(t => t.name === "keelbay_send")?.inputSchema.properties).toHaveProperty("artifactIds");
    const schema = tools.find(t => t.name === "keelbay_artifact_put")?.outputSchema;
    expect(schema?.required).toEqual(expect.arrayContaining(["artifactId", "name", "byteSize", "version", "hash"]));
    const data = Buffer.from("独立评审 · 79079\r\n");
    const name = "review · 复核 artifactId=display only.patch";
    const count = runtime().bus.artifacts.size;
    const result = await client.callTool({ name: "keelbay_artifact_put", arguments: {
      name, contentBase64: data.toString("base64"), conversationId: "room_dev",
    } });
    expect(result.isError).toBeFalsy();
    expect(runtime().bus.artifacts.size).toBe(count + 1);
    const receipt = artifactReceipt.parse(result.structuredContent);
    expect(receipt).toEqual({
      artifactId: expect.stringMatching(/^art_/), name, byteSize: data.byteLength, version: 1,
      hash: "h" + createHash("sha256").update(data).digest("hex"),
    });
    expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("Stored artifactId=" + receipt.artifactId + " · " + name) }]);
    const opened = await call(client, "keelbay_artifact_get", { artifactId: receipt.artifactId });
    expect(opened.text).toContain(data.toString("base64"));
    expect(runtime().bus.artifacts.size).toBe(count + 1);
    const missing = await client.callTool({ name: "keelbay_artifact_put", arguments: {} });
    expect(missing.isError).toBe(true);
    expect(missing.structuredContent).toBeUndefined();
    expect(runtime().bus.artifacts.size).toBe(count + 1);
  });

  it("artifact put → send with artifactIds → peer get reads the same bytes", async () => {
    const builder = await connect(["--session", "s_builder"]);
    const lead = await connect(["--session", "s_lead"]);
    const put = await call(builder, "keelbay_artifact_put", {
      name: "notes.md",
      contentBase64: Buffer.from("# notes from builder").toString("base64"),
      conversationId: "room_dev",
    });
    expect(put.isError).toBe(false);
    expect(put.text).toMatch(/h[0-9a-f]{64}/);
    expect(put.text).toContain("keelbay_work_submit");
    expect(put.text).toContain("keelbay_send.artifactIds");
    const artifactId = /artifactId=(\S+)/.exec(put.text)![1]!;
    const sent = await call(builder, "keelbay_send", {
      text: "@lead attached notes",
      artifactIds: [artifactId],
    });
    expect(sent.isError).toBe(false);
    expect(sent.text).toContain("s_lead:");

    const inbox = await call(lead, "keelbay_inbox");
    expect(inbox.text).toContain("attached notes");
    expect(inbox.text).toContain(`artifactId=${artifactId}`);

    const got = await call(lead, "keelbay_artifact_get", { artifactId });
    expect(got.isError).toBe(false);
    expect(got.text).toContain("name=notes.md");
    const b64 = /contentBase64=(\S+)/.exec(got.text)?.[1] ?? "";
    expect(Buffer.from(b64, "base64").toString("utf8")).toBe("# notes from builder");
  });

  it("an agent that never reads cannot be mistaken for one that did (submitted stays unread)", async () => {
    const before = (await snapshot()).receipts.filter((r: Json) => r.proofLevel === "agent_ack").length;
    await post("/api/conversations/room_dev/send", { text: "没人读的消息", idempotencyKey: "mcp_unread" });
    const after = await snapshot();
    expect(after.receipts.filter((r: Json) => r.proofLevel === "agent_ack").length).toBe(before);
  });

  it("does not authorize by PID and revokes an explicitly paired client on archive", async () => {
    const registered = await post("/api/sessions", {
      provider: "codex",
      host: "terminal",
      nativeIdentity: `pid-${process.pid}`,
      displayName: "进程绑定会话",
      alias: "pidbound",
    });
    await post("/api/rooms/room_dev/members", { participantId: `p_${registered.id.slice(2)}` });
    const agent = await connect();
    const unpaired = await call(agent,"keelbay_room");
    expect(unpaired.isError).toBe(true);
    expect((await agent.listTools()).tools.map(t=>t.name)).not.toContain("keelbay_room");
    const paired=await connect(["--session",registered.id]);
    expect((await call(paired,"keelbay_room")).text).toContain("you are @pidbound");
    const archived = await post(`/api/sessions/${registered.id}`, { archived: true });
    expect(archived.archivedAt).toBeTruthy();
    expect((await call(paired, "keelbay_inbox")).isError).toBe(true);
    expect((await paired.listTools()).tools).toEqual([]);
  });

  it("--print-config emits absolute, copy-pasteable connection snippets without side effects", async () => {
    const { execFileSync } = await import("node:child_process");
    const out = execFileSync(process.execPath, [launcherPath, "--print-config"], { cwd: tmpdir(), encoding: "utf8" });
    expect(out).toContain("[mcp_servers.keelbay]");
    expect(out).toContain("claude mcp add keelbay --");
    expect(out.replace(/\\/g, "/")).toContain(launcherPath.replace(/\\/g, "/"));
    expect(out).toContain(process.execPath.replace(/\\/g, "/"));
    expect(out).not.toContain("8787\"]"); // default daemon needs no env override
  });

  it("explains how to start the daemon when it is unreachable", async () => {
    const client = await connect(["--session", "s_lead"], "http://127.0.0.1:1");
    for (let i = 0; i < 2; i++) {
      const names = (await client.listTools()).tools.map(t => t.name);
      expect(names).toContain("keelbay_inbox");
      expect(names).not.toContain("keelbay_plan_set");
    }
    const result = await call(client, "keelbay_inbox");
    expect(result.isError).toBe(true);
    expect(result.text).toContain("npm run daemon:serve");
  });

  it("serializeWithMcpBudget enforces <= 16 KiB UTF-8 limit on pure Chinese and 4-byte emoji payloads without splitting code points", async () => {
    const { serializeWithMcpBudget } = await import("./server.js");
    const cjkPayload = {
      entries: [
        {
          version: "v-cjk-1",
          topic: "跨币种结算与审计长篇条例",
          content: "跨币种采购折算规则：按开票日央行中间价折算并保留两位小数，严禁使用月底汇率。".repeat(400),
        },
      ],
    };
    const outCjk = serializeWithMcpBudget("keelbay_memory_search", cjkPayload);
    expect(Buffer.byteLength(outCjk, "utf8")).toBeLessThanOrEqual(16 * 1024);
    const parsedCjk = JSON.parse(outCjk);
    expect(parsedCjk.truncatedByBudget).toBe(true);
    expect(parsedCjk.entries[0].content).toContain("跨币种采购折算规则");
    expect(parsedCjk.entries[0].content).not.toMatch(/[\uD800-\uDFFF]/);

    const emojiPayload = {
      entries: [
        {
          version: "v-emoji-1",
          topic: "emoji-stress",
          content: "🚀🧪🔐中文混合校验".repeat(1500),
        },
      ],
    };
    const outEmoji = serializeWithMcpBudget("keelbay_memory_search", emojiPayload);
    expect(Buffer.byteLength(outEmoji, "utf8")).toBeLessThanOrEqual(16 * 1024);
    const parsedEmoji = JSON.parse(outEmoji);
    expect(parsedEmoji.truncatedByBudget).toBe(true);
    // Verify zero lone UTF-16 surrogates (every high surrogate must be paired with a low surrogate).
    const str = parsedEmoji.entries[0].content as string;
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = str.charCodeAt(i + 1);
        expect(next).toBeGreaterThanOrEqual(0xdc00);
        expect(next).toBeLessThanOrEqual(0xdfff);
        i++;
      } else {
        expect(code < 0xdc00 || code > 0xdfff).toBe(true);
      }
    }
  });

  it("serializeWithMcpBudget trims oversized phases/groups safely and preserves structured keelbay_work_get", async () => {
    const { serializeWithMcpBudget } = await import("./server.js");
    const episodePayload = {
      episodes: [
        {
          workId: "w-ep-1",
          objective: "长对话回合测试".repeat(300),
          phases: [
            { phase: "p1", text: "阶段内容超长中文".repeat(600) },
            { phase: "p2", text: "第二阶段超长内容".repeat(600) },
          ],
        },
      ],
    };
    const outEp = serializeWithMcpBudget("keelbay_work_episodes", episodePayload);
    expect(Buffer.byteLength(outEp, "utf8")).toBeLessThanOrEqual(16 * 1024);
    expect(JSON.parse(outEp).truncatedByBudget).toBe(true);

    const groupedPayload = {
      groups: {
        memories: [{ version: "v1", content: "超大单条记忆".repeat(1500) }],
      },
    };
    const outGrp = serializeWithMcpBudget("keelbay_unified_search", groupedPayload);
    expect(Buffer.byteLength(outGrp, "utf8")).toBeLessThanOrEqual(16 * 1024);
    expect(JSON.parse(outGrp).truncatedByBudget).toBe(true);

    const workGetPayload = {
      steps: [{ submission: { text: "💡".repeat(4096) } }],
      actions: [{ tool: "keelbay_work_open" }],
    };
    const outWg = serializeWithMcpBudget("keelbay_work_get", workGetPayload);
    expect(JSON.parse(outWg).actions[0].tool).toBe("keelbay_work_open");
  });

  it("P2 a11y-check-MCP-LIST-CHANGED: paired stdio reader emits notifications/tools/list_changed on pair, room_trust change, and disconnect-reader while keeping write tools blocked", async () => {
    const reader = await connect();
    let changedCount = 0;
    const waiters: Array<() => void> = [];
    reader.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      changedCount += 1;
      while (waiters.length) waiters.shift()!();
    });
    const waitForCount = async (target: number, timeoutMs = 6000) => {
      const deadline = Date.now() + timeoutMs;
      while (changedCount < target) {
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting for tools/list_changed count >= ${target} (got ${changedCount})`);
        }
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 100);
          waiters.push(() => {
            clearTimeout(t);
            resolve();
          });
        });
      }
    };

    // 1) Start pairing -> owner confirms -> finish keelbay_pair -> MUST emit notifications/tools/list_changed!
    const startPair = JSON.parse((await call(reader, "keelbay_pair")).text) as { state: string; code: string };
    expect(startPair.state).toBe("waiting");
    await post("/api/owner/confirm-reader", { code: startPair.code, name: "Audit Reader MCP" });
    const donePair = JSON.parse((await call(reader, "keelbay_pair")).text) as { state: string; sessionId: string };
    expect(donePair.state).toBe("paired");
    await waitForCount(1);
    expect(changedCount).toBeGreaterThanOrEqual(1);

    // Paired reader still has read-only tools only; write tool MUST fail closed!
    const toolsAfterPair = (await reader.listTools()).tools.map((t) => t.name);
    expect(toolsAfterPair).toContain("keelbay_handoffs");
    expect(toolsAfterPair).not.toContain("keelbay_send");
    const blockedWrite = await call(reader, "keelbay_send", { text: "must fail" });
    expect(blockedWrite.isError).toBe(true);

    // 2) W1-FIX-ux-check: toggling trustTopology on an unrelated private room MUST NOT leak via
    //    `notifications/tools/list_changed` to an isolated external reader!
    const isolatedRoom = runtime().bus.createRoom({
      id: "room_private_iso",
      title: "Private Isolated Room",
      createdBy: "user",
    });
    const countBeforeUnrelated = changedCount;
    runtime().modules.setRoomTrustTopology(isolatedRoom.id, "personal_team");
    runtime().modules.setRoomTrustTopology(isolatedRoom.id, "shared_boundary");
    runtime().modules.setRoomTrustTopology("room_dev", "personal_team");
    await new Promise((r) => setTimeout(r, 250));
    expect(changedCount).toBe(countBeforeUnrelated);

    // 3) Once the paired reader actually enters an authorized room (`room_dev`), auto-downgrade + membership
    //    change MUST wake `?watch=<rev>` and emit `notifications/tools/list_changed`!
    const countBeforeAuthorized = changedCount;
    const readerParticipant = [...runtime().bus.participants.values()].find((p) => p.sessionId === donePair.sessionId);
    expect(readerParticipant).toBeTruthy();
    await runtime().bus.joinRoom({ conversationId: "room_dev", participantId: readerParticipant!.id });
    await waitForCount(countBeforeAuthorized + 1);
    expect(changedCount).toBeGreaterThanOrEqual(countBeforeAuthorized + 1);

    // 4) Owner disconnects reader -> MUST wake `?watch=<rev>` via disconnect-reader/401 and emit list_changed!
    const countBeforeDisconnect = changedCount;
    await post("/api/owner/disconnect-reader", { sessionId: donePair.sessionId });
    await waitForCount(countBeforeDisconnect + 1);
    expect(changedCount).toBeGreaterThanOrEqual(countBeforeDisconnect + 1);
  });
});
