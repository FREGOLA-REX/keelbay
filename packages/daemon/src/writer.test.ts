import { fixtureRequest } from "../../../scripts/fixture-http.js";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, symlinkSync, rmSync, readFileSync, readdirSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { createRuntime } from "./runtime.js";

it("A16 fences a second daemon before hydration and releases the writer on SIGKILL", async () => {
  const root = mkdtempSync(join(tmpdir(), "keelbay-writer-"));
  const home = join(root, "home"),
    alias = join(root, "alias");
  mkdirSync(home);
  symlinkSync(home, alias, "dir");
  const entry = fileURLToPath(new URL("./server.ts", import.meta.url));
  const start = (dir: string) => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `import { startServer } from ${JSON.stringify(entry)};
       const {server, runtime} = await startServer(0, {seedDemo:true, native:()=>[]});
       console.log(JSON.stringify([server.address().port,runtime.store.writerEpoch]));`,
      ],
      { env: { ...process.env, KEELBAY_HOME: dir, KEELBAY_MODULES: "communication,context,work,plan" }, stdio: "pipe" },
    );
    let error = "";
    child.stderr.on("data", (b) => {
      error += b;
    });
    const ready = new Promise<[number, string]>((resolve, reject) => {
      child.once("error", reject);
      child.stdout.once("data", (b) => resolve(JSON.parse(String(b))));
      child.once("close", () => reject(new Error(error)));
    });
    const closed = once(child, "close");
    return { child, ready, closed };
  };
  const children: ReturnType<typeof start>[] = [];
  const launch = (dir: string) => {
    const c = start(dir);
    children.push(c);
    return c;
  };
  try {
    const owner = launch(home);
    const [port, epoch] = await owner.ready;
    const fingerprint = () =>
      readdirSync(home, { recursive: true, withFileTypes: true })
        .filter((f) => f.isFile() && f.name !== "keelbay.db-shm")
        .map((f) => readFileSync(join(f.parentPath, f.name)).toString("base64"));
    const initial = fingerprint();
    const other = launch(alias);
    await expect(other.ready).rejects.toThrow("Cannot acquire exclusive Keelbay writer");
    expect(fingerprint()).toEqual(initial);
    expect((await fetch(`http://127.0.0.1:${port}/api/health`)).ok).toBe(true);
    owner.child.kill("SIGKILL");
    expect((await owner.closed)[1]).toBe("SIGKILL");
    const next = launch(alias);
    const [newPort, newEpoch] = await next.ready;
    expect(newEpoch).not.toBe(epoch);
    const snapshot = (await fixtureRequest(`http://127.0.0.1:${newPort}/api/snapshot`, {}, home).then((r) => r.json())) as any;
    expect(snapshot.sessions.map((s: any) => s.id)).toContain("s_lead");
  } finally {
    for (const c of children) if (c.child.exitCode == null && !c.child.signalCode) c.child.kill("SIGKILL");
    await Promise.all(children.map((c) => c.closed));
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);

it("closes failed startup and rejects a former writer after takeover", () => {
  const prev = process.env.KEELBAY_HOME;
  const home = (process.env.KEELBAY_HOME = mkdtempSync(join(tmpdir(), "keelbay-takeover-")));
  try {
    expect(() => createRuntime({ modules: ["no-such-module"] })).toThrow("unknown module");
    const first = createRuntime();
    const epoch = first.store.writerEpoch;
    try {
      expect(() => createRuntime()).toThrow("exclusive Keelbay writer");
    } finally {
      first.modules.close();
      first.store.close();
    }
    const next = createRuntime();
    try {
      expect(() => next.store.assertWriter(epoch)).toThrow("stale_writer");
      expect(() => first.persist()).toThrow("stale_writer");
    } finally {
      next.modules.close();
      next.store.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
    if (prev) process.env.KEELBAY_HOME = prev;
    else delete process.env.KEELBAY_HOME;
  }
});

it.each([
  ["T1", "before", undefined, 0],
  ["T1", "after", "submitted", 1],
  ["T2", "before", "submitted", 1],
  ["T2", "after", "uncertain", 0],
  ["FileInbox", "before", "uncertain", 0],
  ["FileInbox", "after", "submitted", 1],
  ["T3", "before", "submitted", 1],
  ["T3", "after", "submitted", 1],
] as const)(
  "crash at %s %s commit or publication recovers the intended effect",
  async (phase, edge, expected, files) => {
    const root = mkdtempSync(join(tmpdir(), "keelbay-crash-"));
    const prev = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = root;
    const entry = fileURLToPath(new URL("./runtime.ts", import.meta.url));
    const code = `import {createRuntime,seedDemoRoom} from ${JSON.stringify(entry)};
    import fs from "node:fs";
    import {syncBuiltinESMExports} from "node:module";
    const rt=createRuntime({native:()=>[]});
    await seedDemoRoom(rt);rt.persist();
    const original=rt.store.tx.run.bind(rt.store.tx);
    let n=0;
    const crash=()=>process.kill(process.pid,"SIGKILL");
    if (${phase === "FileInbox"}) {
      const link=fs.linkSync;
      fs.linkSync=(from,to)=>{
        link(from,to);
        if(to.startsWith(rt.paths.inbox+"/") && to.endsWith("${edge === "before" ? ".json" : ".txt"}")) crash();
      };
      syncBuiltinESMExports();
    }
    rt.store.tx.run=fn=>original(tx=>{
      const result=fn(tx);
      if(++n===${Number(phase.slice(1))}){
        if(${edge === "before"})crash();else tx.afterCommit(crash);
      }
      return result;
    });
    await rt.modules.call("user","keelbay_work_start",{
      roomId:"room_dev",objective:"check",assignee:"s_builder",requiredItems:["result"],idempotencyKey:"single"
    });
    process.exit(17);`;
    try {
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
        stdio: "pipe",
        env: { ...process.env, KEELBAY_MODULES: "communication,work" },
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      expect((await once(child, "close"))[1], stderr).toBe("SIGKILL");
      if (phase === "FileInbox") {
        const names = readdirSync(join(root, "inbox"), { recursive: true }).map(String);
        expect(names.filter((n) => n.endsWith(".json"))).toHaveLength(1);
        expect(names.filter((n) => n.endsWith(".txt"))).toHaveLength(files);
        expect(names.filter((n) => n.startsWith(".keelbay-"))).toHaveLength(2);
      }
      const rt = createRuntime({ hydrate: true, native: () => [], modules: ["communication", "work"] });
      try {
        await rt.tick();
        await rt.tick();
        expect(rt.bus.deliveries.map((d) => d.state)).toEqual(expected ? [expected] : []);
        const stored = rt.store.records<{ attempts: unknown[] }>("work");
        expect(stored.size).toBe(expected ? 1 : 0);
        expect(rt.bus.events.filter((e) => e.eventType === "ModuleChanged")).toHaveLength(expected ? 1 : 0);
        if (expected) {
          const delivery = rt.bus.deliveries[0];
          const submissions = rt.store.submissions.history(delivery.id);
          expect(submissions).toHaveLength(1);
          expect(submissions[0].state).toBe(expected === "submitted" ? "confirmed" : "uncertain");
          expect(delivery.attemptCount).toBe(1);
          expect(rt.bus.receipts).toHaveLength(files);
          expect(rt.bus.unreadDeliveries("s_builder")).toHaveLength(files);
          if (files) {
            const path = rt.bus.receipts[0].nativeMessageId!;
            expect(readFileSync(path, "utf8")).toBe(rt.bus.contextSnapshots.get(delivery.id)!.query);
            expect(JSON.parse(readFileSync(path.slice(0, -4) + ".json", "utf8"))).toMatchObject({
              deliveryId: delivery.id, submissionId: submissions[0].id, sessionId: "s_builder", path,
            });
          }
        }
        expect(readdirSync(rt.paths.inbox).filter((name) => name.startsWith(".keelbay-"))).toEqual([]);
        expect(
          readdirSync(rt.paths.inbox, { recursive: true }).filter((file) => String(file).endsWith(".txt")),
        ).toHaveLength(files);
      } finally {
        rt.modules.close();
        rt.store.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
      if (prev) process.env.KEELBAY_HOME = prev;
      else delete process.env.KEELBAY_HOME;
    }
  },
  15000,
);
