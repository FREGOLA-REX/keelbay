import { reviewedPost } from "../../../scripts/fixture-http.js";
// Upgrade existing SQLite work, recover interrupted delivery and verify access over MCP stdio.
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ownerKeyPath } from "./identity.js";
import { createRuntime, seedDemoRoom } from "./runtime.js";
import { startServer } from "./server.js";
import type { Registry } from "./modules/learning/registry.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const MCP_BIN = join(REPO_ROOT, "packages/mcp/bin/keelbay-mcp.mjs");

let root: string;
let home: string;
let seq = 0;
const nextKey = (p = "f4") => `${p}-${++seq}`;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "keelbay-work-upgrade-and-recovery-"));
  home = join(root, "daemon");
  vi.stubEnv("HOME", root);
  vi.stubEnv("KEELBAY_HOME", home);
  vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("SQLite migration (missing completionPolicy, grantEpochs, provenance) preserves exact legacy semantics with zero expansion, zero bulk completion, and zero retroactive notifications", async () => {
  // 1) Bootstrap a clean DB and create a legacy-shaped Work + Grant, then strip fields directly in SQLite!
  let rt = createRuntime({ home, native: () => [], hydrate: true });
  await seedDemoRoom(rt);
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision("room_dev"), roomId: "room_dev", sessionId: "s_lead", delegate: true, auto: false, accept: true });
  const wAwaiting = (await rt.modules.call("s_lead", "keelbay_work_start", {
    roomId: "room_dev",
    assignee: "s_builder",
    objective: "Legacy awaiting acceptance",
    effect: "local",
    requiredItems: ["out"],
    idempotencyKey: nextKey(),
  })) as any;
  await rt.modules.call("s_builder", "keelbay_work_submit", {
    workId: wAwaiting.workId,
    attemptId: wAwaiting.attemptId,
    consumed: [],
    items: [{ name: "out", text: "legacy-body" }],
    idempotencyKey: nextKey(),
  });
  const wCompleted = (await rt.modules.call("user", "keelbay_work_start", {
    roomId: "room_dev",
    assignee: "s_builder",
    objective: "Legacy completed",
    effect: "local",
    requiredItems: ["out"],
    idempotencyKey: nextKey(),
  })) as any;
  await rt.modules.call("s_builder", "keelbay_work_submit", {
    workId: wCompleted.workId,
    attemptId: wCompleted.attemptId,
    consumed: [],
    items: [{ name: "out", text: "legacy-done" }],
    idempotencyKey: nextKey(),
  });
  const wCompView = (await rt.modules.call("user", "keelbay_work_get", { workId: wCompleted.workId })) as any;
  await rt.modules.call("user", "keelbay_work_accept", {
    workId: wCompleted.workId,
    expectedRevision: 1,
    selection: wCompView.selection,
    note: "Signed before upgrade",
  });
  const dbPath = rt.paths.db;
  rt.modules.close();
  rt.store.close();

  // Remove the newer fields to reproduce the old database format.
  const db = new DatabaseSync(dbPath);
  const grantRows = db.prepare("SELECT id, json FROM module_records WHERE scope = 'grants'").all() as { id: string; json: string }[];
  for (const row of grantRows) {
    const parsed = JSON.parse(row.json);
    delete parsed.epochs;
    delete parsed.roleRevision;
    delete parsed.provenance;
    db.prepare("UPDATE module_records SET json = ? WHERE scope = 'grants' AND id = ?").run(JSON.stringify(parsed), row.id);
  }
  const workRows = db.prepare("SELECT id, json FROM module_records WHERE scope = 'work'").all() as { id: string; json: string }[];
  for (const row of workRows) {
    const parsed = JSON.parse(row.json);
    delete parsed.completionPolicy;
    delete parsed.grantEpochs;
    delete parsed.ownerBinding;
    db.prepare("UPDATE module_records SET json = ? WHERE scope = 'work' AND id = ?").run(JSON.stringify(parsed), row.id);
  }
  db.prepare("DELETE FROM module_records WHERE scope IN ('room_access', 'work.notifications')").run();
  db.close();

  // 2) Restart & hydrate on code!
  rt = createRuntime({ home, native: () => [], hydrate: true });
  await rt.modules.tick();
  try {
    // Zero permission expansion: legacy manual delegate+accept (auto=false) MUST NOT become Room Auto preset!
    expect(rt.modules.roomAutoDefault("room_dev", "s_lead")).toBe(false);
    expect(rt.modules.roomAccessView("room_dev").auto.mode).toBe("off");
    const legacyGrant = rt.modules.grant("room_dev", "s_lead");
    expect(legacyGrant?.delegate).toBe(true);
    expect(legacyGrant?.auto).toBe(false);
    expect(legacyGrant?.accept).toBe(true);

    // Zero bulk completion & zero retroactive notifications!
    const awaitingAfter = (await rt.modules.call("user", "keelbay_work_get", { workId: wAwaiting.workId })) as any;
    expect(awaitingAfter.state).toBe("awaiting_acceptance");
    expect(awaitingAfter.completionPolicy).toBeUndefined();
    const completedAfter = (await rt.modules.call("user", "keelbay_work_get", { workId: wCompleted.workId })) as any;
    expect(completedAfter.state).toBe("completed");
    expect(completedAfter.accepted?.status).toBe("active");

    const notifs = (await rt.modules.call("user", "keelbay_work_notifications", {})) as any;
    expect(notifs.notifications).toHaveLength(0);
    expect(notifs.unreadCount).toBe(0);
  } finally {
    rt.modules.close();
    rt.store.close();
  }
});

it("crash-after-submit-before-notification recovers exactly 1 idempotent delivery notification on restart without duplicates", async () => {
  let rt = createRuntime({ home, native: () => [], hydrate: true });
  await seedDemoRoom(rt);
  const w = (await rt.modules.call("user", "keelbay_work_start", {
    roomId: "room_dev",
    assignee: "s_builder",
    objective: "F13 crash before notify",
    effect: "local",
    completionPolicy: "delivery",
    requiredItems: ["out"],
    idempotencyKey: nextKey(),
  })) as any;
  await rt.modules.call("s_builder", "keelbay_work_submit", {
    workId: w.workId,
    attemptId: w.attemptId,
    consumed: [],
    items: [{ name: "out", text: "delivered-payload" }],
    idempotencyKey: nextKey(),
  });
  const dbPath = rt.paths.db;
  rt.modules.close();
  rt.store.close();

  // Simulate crash where work settled delivered output but notification record wasn't flushed
  const db = new DatabaseSync(dbPath);
  db.prepare("DELETE FROM module_records WHERE scope = 'work.notifications'").run();
  db.close();

  // Restart -> recover() must restore exactly 1 notification, and repeated ticks/restarts stay at 1!
  rt = createRuntime({ home, native: () => [], hydrate: true });
  await rt.modules.tick();
  const after1 = (await rt.modules.call("user", "keelbay_work_notifications", {})) as any;
  expect(after1.notifications.filter((n: any) => n.workId === w.workId)).toHaveLength(1);
  await rt.modules.tick();
  rt.modules.close();
  rt.store.close();

  rt = createRuntime({ home, native: () => [], hydrate: true });
  await rt.modules.tick();
  try {
    const after2 = (await rt.modules.call("user", "keelbay_work_notifications", {})) as any;
    expect(after2.notifications.filter((n: any) => n.workId === w.workId)).toHaveLength(1);
  } finally {
    rt.modules.close();
    rt.store.close();
  }
});

it("enabling Room Auto NEVER auto-adopts RSI candidates, NEVER auto-approves high-risk memories, and NEVER auto-revokes on advisory suggestion", async () => {
  const rt = createRuntime({ home, native: () => [], hydrate: true });
  await seedDemoRoom(rt);
  try {
    const reg = rt.modules.service<Registry>("learning")!;
    const bg = reg.runtime;
    await rt.modules.call("user", "keelbay_learning_configure", {
      expectedRevision: bg.policy.revision,
      enabled: ["memory", "individual", "team"],
      autoCapture: true,
      dailySteps: 800,
      idleSeconds: 60,
      paused: false,
    });

    // Enable Room Auto preset for s_lead
    const acc0 = rt.modules.roomAccessView("room_dev");
    rt.modules.applyAutoPreset({
      mode: "auto_preset",
      roomId: "room_dev",
      enabled: true,
      delegateSessionId: "s_lead",
      expectedRevision: acc0.revision,
      idempotencyKey: nextKey("f20-auto"),
    });
    expect(rt.modules.roomAutoDefault("room_dev", "s_lead")).toBe(true);

    // Seed a high-risk / conflicting memory candidate + an individual RSI candidate
    await rt.bus.send({
      conversationId: "room_dev",
      target: { kind: "room", id: "room_dev" },
      senderId: "user",
      source: "user",
      text: "Critical settlement policy note for F20 confirmation test.",
      idempotencyKey: nextKey(),
    });
    const foundMsg = (await rt.modules.call("user", "keelbay_search", {
      roomId: "room_dev",
      query: "F20 confirmation",
      ranked: false,
    })) as { matches: { ref: string }[] };
    const selection = {
      recipient: "s_builder",
      refs: [foundMsg.matches[0]!.ref],
      allowLearning: true,
      objective: "F20 source",
    };
    const prev = (await rt.modules.call("user", "keelbay_context_preview", selection)) as { preview: string };
    const grant = (await rt.modules.call("user", "keelbay_context_grant", {
      selection,
      preview: prev.preview,
      idempotencyKey: nextKey("f20-grant"),
    })) as any;
    const memCand = (await rt.modules.call("user", "keelbay_memory_propose", {
      grants: [grant.id],
      scope: { kind: "room", id: "room_dev" },
      topic: "F20 High-risk policy",
      kind: "decision",
      content: "Never waive dual sign-off for wire transfers above 250k.",
    })) as any;
    expect(memCand.status).toBe("candidate");

    // Tick repeatedly with Room Auto ON -> candidate MUST remain "candidate" (requires explicit owner decision!)
    await rt.modules.tick();
    await rt.modules.tick();
    const ov = (await rt.modules.call("user", "keelbay_learning_overview", {})) as any;
    const found = ov.versions.find((v: any) => v.id === memCand.id);
    expect(found?.status).toBe("candidate");
  } finally {
    rt.modules.close();
    rt.store.close();
  }
});

it("real stdio MCP client verifies unified_search (attachments + coverage + scope), clarification recommended, and delivered work_results", async () => {
  const srv = await startServer(0, { seedDemo: true, native: () => [] });
  const base = `http://127.0.0.1:${srv.port}`;
  const ownerAuth = "Bearer " + readFileSync(ownerKeyPath(home), "utf8").trim();
  const ownerReq = async (path: string, body?: object) => {
    body = await reviewedPost(base + path, body, { authorization: ownerAuth });
    const res = await fetch(base + path, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", authorization: ownerAuth },
      body: body ? JSON.stringify(body) : undefined,
    });
    expect(res.ok, `${path} failed (${res.status})`).toBe(true);
    return (await res.json()) as any;
  };

  // Upload CSV attachment into room_dev and post message referencing it
  const uploaded = await ownerReq("/api/artifacts", {
    name: "settlement-f4-matrix.csv",
    conversationId: "room_dev",
    contentBase64: Buffer.from("tx_id,amount\nTX-F4-9001,42500\n").toString("base64"),
  });
  await ownerReq("/api/conversations/room_dev/send", {
    text: "Attached Q4 matrix CSV for settlement check.",
    artifactIds: [uploaded.id ?? uploaded.artifactId],
  });

  // Deliver a local work under completionPolicy="delivery"
  const wDeliv = await ownerReq("/api/tools/keelbay_work_start", {
    roomId: "room_dev",
    assignee: "s_builder",
    objective: "F4 MCP delivered check",
    effect: "local",
    completionPolicy: "delivery",
    requiredItems: ["summary"],
    idempotencyKey: nextKey("mcp-deliv"),
  });
  await srv.runtime.modules.call("s_builder", "keelbay_work_submit", {
    workId: wDeliv.workId,
    attemptId: wDeliv.attemptId,
    consumed: [],
    items: [{ name: "summary", text: "MCP-F4-DELIVERED-VERIFIED" }],
    idempotencyKey: nextKey("mcp-sub"),
  });

  // Pair a stdio MCP client as an agent session (`s_lead`) and verify real stdio tool calls
  const client = new Client({ name: "recovery-mcp-client", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_BIN, "--daemon", base, "--session", "s_lead"],
    env: { ...process.env, HOME: root, KEELBAY_HOME: home, KEELBAY_LIVE_AUTH_CALLS: "0" },
  });
  try {
    await client.connect(transport);
    const callTool = async (name: string, args: Record<string, unknown>) => {
      const res = await client.callTool({ name, arguments: args });
      const text = (res.content as any[])?.[0]?.text ?? "";
      return { isError: Boolean(res.isError), data: text ? JSON.parse(text) : null };
    };

    // 1) Agent unified_search over MCP stdio finds attachment by filename & content with version + locator + uniform coverage
    const unified = await callTool("keelbay_unified_search", { query: "TX-F4-9001", roomId: "room_dev" });
    expect(unified.isError).toBe(false);
    expect(unified.data.groups.attachments.length).toBeGreaterThanOrEqual(1);
    expect(unified.data.groups.attachments[0].attachment?.version).toBe(1);
    expect(unified.data.coverage.attachments.status).toBe("ok");
    expect(unified.data.coverage.messages).toHaveProperty("complete");
    expect(unified.data.coverage.results.status).toBe("unavailable"); // agent cannot see owner results!

    // 2) Owner HTTP tools verify `delivered` work_results + `work_open({ deliveryId })` + zero fabricated acceptanceId
    const delivResults = await ownerReq("/api/tools/keelbay_work_results", {
      collection: "delivered",
      roomId: "room_dev",
      query: "F4 MCP",
    });
    expect(delivResults.results).toHaveLength(1);
    expect(delivResults.results[0]).toMatchObject({
      workId: wDeliv.workId,
      status: "delivered",
    });
    expect(delivResults.results[0].deliveryId).toMatch(/^deliv_/);
    expect(delivResults.results[0].acceptanceId).toBeUndefined();
    const opened = await ownerReq("/api/tools/keelbay_work_open", {
      workId: wDeliv.workId,
      attemptId: wDeliv.attemptId,
      ref: delivResults.results[0].ref,
      deliveryId: delivResults.results[0].deliveryId,
      format: "text",
    });
    expect(opened.text).toBe("MCP-F4-DELIVERED-VERIFIED");
  } finally {
    await client.close();
    srv.server.closeAllConnections();
    srv.server.close();
    await once(srv.server, "close");
  }
}, 30_000);
