import { mergeWindow, windowRequest, type SnapshotUpdate } from "../apps/web/src/history-window.js";
import { DatabaseSync } from "node:sqlite";
import { fork } from "node:child_process";
import { once } from "node:events";
import { fixtureRequest } from "./fixture-http.js";
// Performance check against docs/ARCHITECTURE.md §10 targets. Run: npx tsx scripts/bench.ts [history=100000]
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MemoryBus } from "@keelbay/core";
import { SqliteSnapshotStore } from "@keelbay/core/node";
import { snapshotForUi } from "../packages/daemon/src/runtime.js";
import { startServer } from "../packages/daemon/src/server.js";

const HISTORY = Number(process.argv.slice(2).find((arg) => !arg.startsWith("--")) ?? 100_000);
if (!Number.isSafeInteger(HISTORY) || HISTORY < 0) throw Error("Expected a nonnegative history size");
const ASSERT_GATES = process.argv.includes("--assert");
const HAS_GC = typeof global.gc === "function";
const SESSIONS = 50;
const ROOMS = 10;
const BODY = "x".repeat(2048);

const pct = (xs: number[], p: number) =>
  [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil((xs.length * p) / 100) - 1)]!;
const stats = (xs: number[]) =>
  `p50 ${pct(xs, 50).toFixed(1)} · p95 ${pct(xs, 95).toFixed(1)} · p99 ${pct(xs, 99).toFixed(1)} ms`;
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(0)} MiB`;
const row = (name: string, value: string, target = "") =>
  console.log(`${name.padEnd(34)} ${value.padEnd(44)} ${target}`);

const home = mkdtempSync(join(tmpdir(), "keelbay-bench-"));
const db = join(home, "keelbay.db");
process.once("exit", () => rmSync(home, { recursive: true, force: true }));

function seed(bus: MemoryBus) {
  for (let i = 0; i < SESSIONS; i += 1) {
    bus.registerSession({
      session: {
        id: `s${i}`,
        provider: i % 2 ? "claude" : "codex",
        harness: "cli",
        host: "terminal",
        nativeIdentity: `n${i}`,
        displayName: `S${i}`,
        alias: `a${i}`,
        communicationEnabled: true,
      },
      participantId: `p${i}`,
    });
  }
  for (let r = 0; r < ROOMS; r += 1) {
    bus.createRoom({ id: `r${r}`, title: `Room ${r}`, createdBy: "user", wakeMode: "swarm" });
  }
}

async function join10(bus: MemoryBus) {
  for (let r = 0; r < ROOMS; r += 1)
    for (let k = 0; k < 11; k += 1)
      await bus.joinRoom({ conversationId: `r${r}`, participantId: `p${(r * 5 + k) % SESSIONS}` });
  for (let r = 0; r < ROOMS; r += 1)
    await bus.updateRoomPolicy({
      conversationId: `r${r}`,
      agentMessagesPerMinute: 1000,
      maxAutoRounds: 100,
      maxConcurrent: 20,
    });
}

const mentions = (r: number) => Array.from({ length: 10 }, (_, k) => `p${(r * 5 + k + 1) % SESSIONS}`);

console.log(`Keelbay bench · history ${HISTORY} · ${SESSIONS} sessions · ${ROOMS} rooms · node ${process.version}\n`);

// ── build history through the real send path, persisting in batches ──
let bus = new MemoryBus();
seed(bus);
await join10(bus);
let store = new SqliteSnapshotStore(db);
let t = performance.now();
for (let i = 0; i < HISTORY; i += 1) {
  const r = i % ROOMS;
  await bus.send({
    conversationId: `r${r}`,
    senderId: "user",
    target: { kind: "room", id: `r${r}` },
    text: `h${i}`,
    mentionParticipantIds: i % 10 === 0 ? mentions(r).slice(0, 3) : [],
    idempotencyKey: `h${i}`,
    source: "user",
  });
  if (i % 5000 === 4999) store.save(bus);
}
store.save(bus);
row(
  "build history",
  `${((HISTORY / (performance.now() - t)) * 1000).toFixed(0)} msg/s · ${bus.deliveries.length} deliveries`,
);
row("generator heap after build", mb(process.memoryUsage().heapUsed));

// ── steady: 2 KiB × 10 recipients, accept + persist per message ──
const accept: number[] = [];
for (let i = 0; i < 400; i += 1) {
  const r = i % ROOMS;
  const s = performance.now();
  await bus.send({
    conversationId: `r${r}`,
    senderId: "user",
    target: { kind: "room", id: `r${r}` },
    text: BODY,
    mentionParticipantIds: mentions(r),
    idempotencyKey: `st${i}`,
    source: "user",
  });
  store.save(bus);
  accept.push(performance.now() - s);
}
row("accept + persist (2 KiB × 10)", stats(accept), "p95 < 50 ms");

// ── burst: 2000 messages as fast as they come ──
t = performance.now();
for (let i = 0; i < 2000; i += 1) {
  const r = i % ROOMS;
  await bus.send({
    conversationId: `r${r}`,
    senderId: "user",
    target: { kind: "room", id: `r${r}` },
    text: BODY,
    mentionParticipantIds: mentions(r).slice(0, 2),
    idempotencyKey: `b${i}`,
    source: "user",
  });
  if (i % 200 === 199) store.save(bus);
}
store.save(bus);
const burstMs = performance.now() - t;
row(
  "burst 2000 (≙ 200/s × 10 s)",
  `${burstMs.toFixed(0)} ms total · ${((2000 / burstMs) * 1000).toFixed(0)} msg/s`,
  "keeps up with 200/s",
);

// ── page / snapshot ──
const page: number[] = [];
for (let i = 0; i < 200; i += 1) {
  const s = performance.now();
  const result = bus.messagePage(`r${i % ROOMS}`, 100);
  if (result.messages.length !== 100) throw Error("Incomplete message page");
  page.push(performance.now() - s);
}
row("latest 100 of a room", stats(page), "p95 < 100 ms");
t = performance.now();
const snapBytes = Buffer.byteLength(JSON.stringify(snapshotForUi(bus)));
row(
  "UI snapshot",
  `${(snapBytes / 1024).toFixed(0)} KiB JSON · ${(performance.now() - t).toFixed(0)} ms`,
  "bounded by window, not history",
);
store.close();

// ── restart ──
bus = undefined as unknown as MemoryBus;
global.gc?.();
if (process.argv.includes("--resident")) {
  const child = fork(new URL("./bench-resident.mjs", import.meta.url), [], {
    execArgv: ["--expose-gc", "--import", "tsx"],
    env: { ...process.env, KEELBAY_HOME: home, KEELBAY_SEED_DEMO: "0" },
  });
  const exit = once(child, "exit");
  try {
    const [port] = await Promise.race([
      once(child, "message"),
      exit.then(() => {
        throw Error("Resident daemon unavailable");
      }),
    ]);
    if (!Number.isInteger(port) || port <= 0) throw Error("Invalid daemon port");
    const timings = [],
      sizes = [];
    let previous: SnapshotUpdate | undefined;
    const incremental = process.argv.includes("--incremental");
    for (let i = 0; i < 10; i++) {
      const start = performance.now();
      const req =
        incremental && previous
          ? {
              method: "POST",
              body: JSON.stringify(windowRequest(previous)),
              headers: { "Content-Type": "application/json" },
            }
          : {};
      const response = await fixtureRequest(`http://127.0.0.1:${port}/api/snapshot`, req, home);
      const payload = await response.text();
      sizes.push(Buffer.byteLength(payload));
      const update = JSON.parse(payload) as SnapshotUpdate;
      const view = mergeWindow(previous, update);
      if (!response.ok || !view?.messages.length) throw Error("Invalid UI snapshot");
      if (incremental && previous) {
        if (
          update.messages.length ||
          update.deliveries.length ||
          update.receipts.length ||
          !update.base ||
          view.deliveries.length !== previous.deliveries.length ||
          view.receipts.length !== previous.receipts.length ||
          view.messages.some((m, k) => m.id !== previous!.messages[k]!.id)
        )
          throw Error("Invalid history cache hit");
      }
      previous = view;
      timings.push(Math.round(performance.now() - start));
    }
    console.log(JSON.stringify({ snapshotMs: timings, bytes: sizes, incremental }));
    child.send("done");
    if ((await exit)[0] !== 0) throw Error("Resident benchmark failed");
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await exit;
    }
  }
}
t = performance.now();
store = new SqliteSnapshotStore(db);
bus = store.load(new MemoryBus({ writer: store }));
row("restart load", `${(performance.now() - t).toFixed(0)} ms · ${bus.messageCount} messages`);
if (HAS_GC) global.gc!();
const heapAfterLoadBytes = process.memoryUsage().heapUsed;
const heapAfterLoadMiB = heapAfterLoadBytes / 1024 / 1024;
row(
  HAS_GC ? "heap after load (gc)" : "heap after load (no-gc)",
  mb(heapAfterLoadBytes),
  HAS_GC ? "< 300 MiB" : "< 300 MiB (run with --expose-gc)",
);
row("compiled contexts (on demand)", String(bus.contextSnapshots.size));
store.close();
bus = undefined as unknown as MemoryBus;
if (HAS_GC) global.gc!();

// ── over HTTP: accept latency and event → SSE latency on the loaded workspace ──
process.env.KEELBAY_HOME = home;
const { server, runtime, port } = await startServer(0, { native: () => [] });
const base = `http://127.0.0.1:${port}`;
if (process.argv.includes("--search")) {
  const database = new DatabaseSync(db, { readOnly: true });
  try {
    if (database.prepare("SELECT name FROM pragma_module_list WHERE name='dbstat'").get()) {
      const sizes = database
        .prepare("SELECT name,SUM(pgsize) bytes FROM dbstat WHERE name GLOB 'messages*' GROUP BY name")
        .all();
      console.log(JSON.stringify({ messageTables: sizes }));
    }
  } finally {
    database.close();
  }
  const latencies = [];
  for (let i = 0; i < 200; i++) {
    const r = "r" + (i % ROOMS);
    const start = performance.now();
    const recent = runtime.bus.messagePage(r, 100);
    latencies.push(performance.now() - start);
    if (
      recent.messages.length !== 100 ||
      recent.messages.some((m, j) => m.conversationId !== r || m.seq !== recent.messages[0]!.seq + j)
    )
      throw Error("Incorrect room page");
  }
  row("stored page of 100", stats(latencies), "p95 < 100 ms");
  const read = (actor: string, body: object) =>
    runtime.modules.call(actor, "keelbay_search", body) as {
      matches: Array<{ messageId: string; text: string; ref: string }>;
    };
  if (HISTORY > 0)
    for (const [subject, actor, body] of [
      ["room-miss", "s0", { source: "r0", query: "退款传输" }],
      ["room-first", "s0", { source: "r0", query: "h0" }],
      ["workspace-miss", "user", { query: "退款传输" }],
    ] as const) {
      const samples: number[] = [];
      for (let i = 0; i < 6; i++) {
        const started = performance.now();
        const result = read(actor, body);
        samples.push(performance.now() - started);
        if (subject === "room-first") {
          if (result.matches.length !== 1 || result.matches[0]?.messageId !== "msg_h0")
            throw Error("Wrong historical message");
          const record = runtime.modules.call(actor, "keelbay_read", { ref: result.matches[0].ref }) as {
            text: string;
          };
          if (record.text !== "h0") throw Error("Wrong original");
        } else if (result.matches.length) throw Error("Unexpected search result");
      }
      console.log(JSON.stringify({ subject, ms: samples.map((ms) => +ms.toFixed(2)) }));
    }
}
const sentAt = new Map<string, number>();
const observed = new Set<string>();
const expected = new Map<string, Set<string>>();
const toUi: number[] = [];
const ctrl = new AbortController();
const stream = await fixtureRequest(`${base}/api/events/stream?since=${Number.MAX_SAFE_INTEGER}`, {
  signal: ctrl.signal,
});
const reader = stream.body!.getReader();
void (async () => {
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
    if (done) return;
    buf += new TextDecoder().decode(value);
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const data = chunk.split("\n").find((l) => l.startsWith("data: "));
      if (!data) continue;
      const event = JSON.parse(data.slice(6));
      const at = event.eventType === "MessageAccepted" ? sentAt.get(event.entityId) : undefined;
      if (at !== undefined) {
        observed.add(event.entityId);
        toUi.push(performance.now() - at);
      }
    }
  }
})();
const http: number[] = [];
for (let i = 0; i < 300; i += 1) {
  const r = i % ROOMS;
  const s = performance.now();
  const messageId = `msg_http${i}`;
  sentAt.set(messageId, s);
  expected.set(messageId, new Set(mentions(r).map((p) => "s" + p.slice(1))));
  await fixtureRequest(`${base}/api/conversations/r${r}/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: BODY, mentionParticipantIds: mentions(r), idempotencyKey: `http${i}` }),
  }).then(async (res) => {
    const body = (await res.json()) as {
      message?: { id: string };
      deliveries?: { state: string; messageId: string }[];
    };
    if (
      !res.ok ||
      body.message?.id !== messageId ||
      body.deliveries?.length !== 10 ||
      body.deliveries.some((d) => d.state !== "submitted" || d.messageId !== messageId)
    )
      throw Error("Unexpected delivery batch " + i);
  });
  http.push(performance.now() - s);
}
await new Promise((r) => setTimeout(r, 300));
row("HTTP send (accept + persist)", stats(http), "p95 < 50 ms");
row("event → SSE client", toUi.length ? stats(toUi) : "no events", "p95 < 200 ms");
t = performance.now();
const snapRes = await fixtureRequest(`${base}/api/snapshot`);
if (!snapRes.ok) throw Error("Snapshot unavailable");
const response = await snapRes.arrayBuffer();
JSON.parse(Buffer.from(response).toString("utf8"));
row("GET /api/snapshot", `${(response.byteLength / 1024).toFixed(0)} KiB · ${(performance.now() - t).toFixed(0)} ms`);
if (observed.size !== sentAt.size || toUi.length !== sentAt.size) throw Error("SSE count mismatch");
const filed = runtime.bus.deliveries.filter((d) => d.messageId.startsWith("msg_http"));
if (filed.length !== 3000) throw Error("Unexpected fanout");
for (const delivery of filed) {
  const session = runtime.bus.sessions.get(delivery.recipientSessionId);
  if (!session || !expected.get(delivery.messageId)?.delete(session.id))
    throw Error("Unexpected or duplicate recipient " + delivery.id);
  const writes = runtime.bus.receiptsForDelivery(delivery.id).filter((r) => r.proofLevel === "written");
  const path = writes[0]?.nativeMessageId;
  if (
    writes.length !== 1 ||
    !path ||
    dirname(path) !== runtime.inbox.inboxDir(session) ||
    readFileSync(path, "utf8") !== runtime.bus.contextSnapshots.get(delivery.id)?.query
  )
    throw Error("Receipt or delivered file mismatch " + delivery.id);
  const meta = JSON.parse(readFileSync(path.replace(/\.txt$/, ".json"), "utf8"));
  if (
    meta.messageId !== delivery.messageId ||
    meta.deliveryId !== delivery.id ||
    meta.submissionId !== delivery.submissionId ||
    meta.bindingEpoch !== delivery.bindingEpoch ||
    meta.messageRevision !== delivery.messageRevision ||
    meta.sessionId !== session.id ||
    meta.nativeIdentity !== session.nativeIdentity ||
    meta.path !== path
  )
    throw Error("Incorrect envelope " + delivery.id);
}
if ([...expected.values()].some((recipients) => recipients.size)) throw Error("Missing recipients");
const httpSendP95Ms = pct(http, 95);
const sseP95Ms = toUi.length ? pct(toUi, 95) : Number.POSITIVE_INFINITY;
const gatesPassed = HAS_GC && heapAfterLoadMiB < 300 && httpSendP95Ms < 50 && sseP95Ms < 200;
console.log(
  JSON.stringify({
    benchSummary: {
      history: HISTORY,
      gcAvailable: HAS_GC,
      heapAfterLoadMiB: Number(heapAfterLoadMiB.toFixed(1)),
      httpSendP95Ms: Number(httpSendP95Ms.toFixed(1)),
      sseP95Ms: Number(sseP95Ms.toFixed(1)),
      gatesPassed,
    },
  }),
);
console.log(
  "Verified 300 sends, 300 unique SSE events and 3000 unique addressed receipts, envelopes and exact delivered files",
);
ctrl.abort();
server.closeAllConnections();
server.close();
if (ASSERT_GATES) {
  if (!HAS_GC) throw Error("bench --assert requires node --expose-gc so heap after load (gc) is measured honestly");
  if (heapAfterLoadMiB >= 300) throw Error(`bench --assert failed: heap after load (gc) ${heapAfterLoadMiB.toFixed(1)} MiB >= 300 MiB`);
  if (httpSendP95Ms >= 50) throw Error(`bench --assert failed: HTTP send p95 ${httpSendP95Ms.toFixed(1)} ms >= 50 ms`);
  if (sseP95Ms >= 200) throw Error(`bench --assert failed: SSE p95 ${sseP95Ms.toFixed(1)} ms >= 200 ms`);
}
